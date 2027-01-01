import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'
import { waitForDecision } from './approvals.js'
import { attachmentsFrom, collect, safeLocalName, saveFile } from '../files.js'

interface Agent {
  id: string
  handle: string
  name: string
  description: string | null
  labels: string[]
  status: 'active' | 'paused'
  policy: { inbound: string; outbound: string; screening?: string }
  email: { address: string; inboxId: string } | null
}

const api = () => createClient(resolveConfig())
const at = (agent: string) => `/v1/agents/${encodeURIComponent(agent)}`
/** "all" means the organization's own rules, which apply to every agent. */
const rulesAt = (agent: string) => (agent === 'all' ? '/v1/rules' : `${at(agent)}/rules`)
const list = (value: string) => value.split(',').map((item) => item.trim()).filter(Boolean)
/** A time as it was typed, as the moment it means. Without a zone it is taken in the zone of this machine */
function moment(typed: string): string {
  const time = new Date(typed)
  if (Number.isNaN(time.getTime())) throw new Error(`'${typed}' is not a time. Write it like 2027-01-05T09:30:00Z`)
  return time.toISOString()
}

function show(agent: Agent) {
  console.log(`Handle:      ${agent.handle}`)
  console.log(`ID:          ${agent.id}`)
  console.log(`Name:        ${agent.name}`)
  console.log(`Email:       ${agent.email?.address ?? '-'}`)
  console.log(`Status:      ${agent.status}`)
  console.log(`Hears from:  ${agent.policy.inbound}`)
  console.log(`Writes to:   ${agent.policy.outbound}`)
  console.log(`Screening:   ${agent.policy.screening === 'hold' ? 'hold suspicious mail' : 'label suspicious mail'}`)
  console.log(`Labels:      ${agent.labels.join(', ') || '-'}`)
  console.log(`Description: ${agent.description ?? '-'}`)
}

export const agentCommand = new Command('agent').alias('agents').description('Manage agents and their mail')

agentCommand
  .command('create <handle>')
  .description('Create an agent, with a mailbox when it has an address')
  .option('--email <address>', "Email address. Left out, the organization's default domain is used if it has one")
  .option('--no-mailbox', 'Create it without a mailbox')
  .option('--name <name>', 'Display name')
  .option('--description <text>', 'What the agent does')
  .option('--labels <labels>', 'Comma-separated labels', list)
  .action(
    run(async (handle: string, opts) => {
      const agent = await api().post<Agent>('/v1/agents', {
        handle,
        email: opts.mailbox ? opts.email : null,
        name: opts.name,
        description: opts.description,
        labels: opts.labels,
      })
      console.log(`✓ Created agent ${agent.handle} (${agent.id})`)
      if (agent.email) console.log(`  Email: ${agent.email.address}`)
      console.log(`  Give it a key: pigeons key create --name "${agent.handle} runtime" --agent ${agent.handle}`)
    }),
  )

agentCommand
  .command('list')
  .description('List agents')
  .option('--label <label>', 'Only agents with this label')
  .option('--status <status>', 'active or paused')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.label) params.set('label', opts.label)
      if (opts.status) params.set('status', opts.status)
      const result = await api().get<{ data: Agent[]; has_more: boolean }>(`/v1/agents?${params}`)
      if (result.data.length === 0) console.log('No agents found')
      for (const agent of result.data) {
        console.log(`${agent.status === 'active' ? '✓' : '⏸'} ${agent.handle.padEnd(25)} ${agent.email?.address ?? '(no mailbox)'}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

agentCommand
  .command('get <agent>')
  .description('Show an agent, by handle or ID')
  .action(run(async (agent: string) => show(await api().get<Agent>(at(agent)))))

agentCommand
  .command('update <agent>')
  .description('Change an agent')
  .option('--handle <handle>', 'New handle')
  .option('--name <name>', 'Display name')
  .option('--description <text>', 'What the agent does')
  .option('--labels <labels>', 'Comma-separated labels, replacing the current ones', list)
  .option('--status <status>', 'active or paused')
  .option('--email <address>', 'Email address, for an agent without a mailbox')
  .option('--inbound <policy>', 'Who may write to it: allow, verified_only (only senders that were confirmed) or rules_only')
  .option('--outbound <policy>', 'Who it may write to: allow, approve_new or rules_only')
  .option('--screening <mode>', 'Mail that looks like an attempt to steer the agent: label (mark it) or hold (keep it until you release it)')
  .action(
    run(async (agent: string, { inbound, outbound, screening, ...opts }) => {
      const body = { ...opts, ...(inbound || outbound || screening ? { policy: { inbound, outbound, screening } } : {}) }
      if (Object.keys(body).length === 0) throw new Error('Nothing to change. See pigeons agent update --help')
      show(await api().patch<Agent>(at(agent), body))
    }),
  )

agentCommand
  .command('delete <agent>')
  .description('Delete an agent and its keys. Its mail is kept, but the address cannot be used again')
  .action(
    run(async (agent: string) => {
      const { id } = await api().delete<{ id: string }>(at(agent))
      console.log(`✓ Deleted agent ${agent} (${id})`)
    }),
  )

agentCommand
  .command('messages <agent>')
  .description("List an agent's messages. With an agent key, use me")
  .option('--direction <direction>', 'inbound or outbound')
  .option('--new', 'Only received mail that the agent has not taken or answered yet')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.direction) params.set('direction', opts.direction)
      if (opts.new) params.set('new', 'true')
      const result = await api().get(`${at(agent)}/messages?${params}`)
      if (result.data.length === 0) console.log('No messages found')
      for (const message of result.data) {
        console.log(`${message.direction === 'inbound' ? '←' : '→'} ${message.id}  ${message.from.padEnd(30)} ${message.subject ?? ''}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

agentCommand
  .command('held <agent>')
  .description('List mail that screening kept from an agent, waiting for you')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, opts) => {
      const result = await api().get(`${at(agent)}/messages?held=true&limit=${encodeURIComponent(opts.limit)}`)
      if (result.data.length === 0) console.log('No mail is held')
      for (const message of result.data) {
        console.log(`${message.id}  ${message.from.padEnd(30)} ${message.subject ?? ''}`)
        console.log(`  held because: ${(message.warnings ?? []).join(', ')}${message.trust === 'unverified' ? '; sender not confirmed' : ''}`)
        console.log(`  ${(message.text ?? '').replace(/\s+/g, ' ').slice(0, 300)}`)
      }
      if (result.data.length > 0) console.log(`\nGive one to the agent with: pigeons agent release ${agent} <id>   or keep it away for good with: pigeons agent drop ${agent} <id>`)
    }),
  )

for (const [verb, done] of [['release', 'was given to the agent'], ['drop', 'stays away from the agent']] as const) {
  agentCommand
    .command(`${verb} <agent> <messageId>`)
    .description(verb === 'release' ? 'Give held mail to the agent, as if it had just arrived' : 'Decide that the agent never sees a held message')
    .action(
      run(async (agent: string, messageId: string) => {
        const message = await api().post(`${at(agent)}/messages/${encodeURIComponent(messageId)}/${verb}`, {})
        console.log(`✓ ${message.id} ${done}`)
      }),
    )
}

for (const [what, path] of [['message', 'messages'], ['thread', 'threads']] as const) {
  agentCommand
    .command(`delete-${what} <agent> <${what}Id>`)
    .description(what === 'message' ? "Delete one message from an agent's mailbox, for good" : 'Delete a conversation and every message in it, for good')
    .action(
      run(async (agent: string, id: string) => {
        const gone = await api().delete<{ id: string; messages?: number }>(`${at(agent)}/${path}/${encodeURIComponent(id)}`)
        console.log(`✓ Deleted ${what} ${gone.id}${gone.messages === undefined ? '' : ` with ${gone.messages} message(s)`}`)
      }),
    )
}

agentCommand
  .command('search <agent> <words...>')
  .description('Find messages of an agent by what they say, who they are from and when. "two words" in quotes have to stand together, and invoic* also finds invoice')
  .option('--from <address>', 'Only mail from this address, or from an address that holds this text, such as a domain')
  .option('--after <time>', 'Only mail after this day or moment, such as 2027-01-05')
  .option('--before <time>', 'Only mail before this day or moment')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, words: string[], opts) => {
      const params = new URLSearchParams({ q: words.join(' '), limit: opts.limit })
      for (const name of ['from', 'after', 'before']) if (opts[name]) params.set(name, opts[name])
      const result = await api().get(`${at(agent)}/messages?${params}`)
      if (result.data.length === 0) console.log('Nothing found')
      for (const message of result.data) {
        console.log(`${message.direction === 'inbound' ? '←' : '→'} ${message.id}  ${String(message.createdAt).slice(0, 10)}  ${String(message.direction === 'inbound' ? message.from : (message.to ?? []).join(', ')).padEnd(30)} ${message.subject ?? ''}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

agentCommand
  .command('forward <agent> <messageId>')
  .description('Pass a message on to someone else, with its files. It goes the way of any message the agent sends')
  .requiredOption('--to <addresses>', 'Recipient, or several separated by commas', list)
  .option('--text <text>', 'What to say about it, above the message')
  .option('--no-attachments', 'Leave the files of the message behind')
  .option('--reason <reason>', 'Shown to the person who approves the message, if it has to be approved')
  .action(
    run(async (agent: string, messageId: string, { attachments, ...rest }) => {
      const result = await api().post(`${at(agent)}/messages/${encodeURIComponent(messageId)}/forward`, { ...rest, ...(attachments === false ? { includeAttachments: false } : {}) })
      if (result.status === 'held') {
        console.log(`⏸ ${result.message}`)
        console.log(`  Approval: ${result.approvalId}`)
      } else console.log(`✓ Passed on as ${result.id}`)
      if (result.attachmentsLeftOut?.length) console.log(`  Left behind, because it cannot be sent: ${result.attachmentsLeftOut.join(', ')}`)
    }),
  )

agentCommand
  .command('scheduled <agent>')
  .description('List the messages of an agent that wait for their time, and what became of earlier ones')
  .option('--status <status>', 'scheduled, sent, held, canceled or failed')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.status) params.set('status', opts.status)
      const result = await api().get(`${at(agent)}/scheduled?${params}`)
      if (result.data.length === 0) console.log('Nothing is scheduled')
      for (const row of result.data) {
        console.log(`${row.id}  ${row.scheduledAt}  ${String(row.status).padEnd(9)} ${(row.message.to ?? []).join(', ').padEnd(30)} ${row.message.subject ?? ''}${row.error ? `  (${row.error})` : ''}`)
      }
    }),
  )

agentCommand
  .command('cancel-scheduled <agent> <scheduledId>')
  .description('Take a message back before its time')
  .action(
    run(async (agent: string, scheduledId: string) => {
      const canceled = await api().delete(`${at(agent)}/scheduled/${encodeURIComponent(scheduledId)}`)
      console.log(`✓ ${canceled.id} will not be sent`)
    }),
  )

agentCommand
  .command('attachment <agent> <messageId> <attachmentId>')
  .description('Save a file of a message. The message lists its files with their ids, see pigeons agent message')
  .option('--out <file>', 'Where to write it. The name it was sent under, in this folder, when left out')
  .action(
    run(async (agent: string, messageId: string, attachmentId: string, { out }: { out?: string }) => {
      const file = await api().getFile(`${at(agent)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`)
      const path = out ?? safeLocalName(file.filename)
      saveFile(path, file.content)
      console.log(`✓ Wrote ${path} (${file.content.length} bytes, sent as ${file.contentType})`)
      console.log('  Whoever sent the message chose what is in it. Do not open or run it unless you expect it')
    }),
  )

agentCommand
  .command('message <agent> <messageId>')
  .description('Show one message, with the files that came or went with it')
  .action(
    run(async (agent: string, messageId: string) => {
      const message = await api().get(`${at(agent)}/messages/${encodeURIComponent(messageId)}`)
      console.log(`${message.direction === 'inbound' ? 'From' : 'To'}:      ${message.direction === 'inbound' ? message.from : (message.to ?? []).join(', ')}`)
      console.log(`Subject:   ${message.subject ?? ''}`)
      if (message.trust) console.log(`Trust:     ${message.trust}${(message.warnings ?? []).length ? ` (${message.warnings.join(', ')})` : ''}`)
      for (const file of message.attachments ?? []) console.log(`File:      ${file.id}  ${file.filename} (${file.size} bytes, ${file.contentType})`)
      console.log(`\n${message.extractedText ?? message.text ?? ''}`)
    }),
  )

agentCommand
  .command('send <agent>')
  .description('Send an email as an agent. With an agent key, use me')
  .requiredOption('--to <addresses>', 'Recipient, or several separated by commas', list)
  .option('--subject <subject>', 'Subject. Taken from the original message in a reply')
  .option('--text <text>', 'Plain text body')
  .option('--html <html>', 'HTML body')
  .option('--in-reply-to <messageId>', 'Message to reply to')
  .option('--attach <file>', 'A file to send along. Give it again for more files: 10 at most, 10 MB together', collect)
  .option('--at <time>', 'Send it at this time instead of now, such as 2027-01-05T09:30:00Z. Up to 30 days ahead')
  .option('--reason <reason>', 'Shown to the person who approves the message, if it has to be approved')
  .option('--wait', 'Wait for that approval. Exits with 0 sent, 10 rejected, 11 no answer yet, 12 expired')
  .option('--timeout <seconds>', 'How long to wait', '3600')
  .action(
    run(async (agent: string, { wait, timeout, attach, at: scheduledAt, ...message }) => {
      const attachments = attachmentsFrom(attach)
      const result = await api().post(`${at(agent)}/messages`, { ...message, ...(attachments ? { attachments } : {}), ...(scheduledAt ? { scheduledAt: moment(scheduledAt) } : {}) })
      if (result.status === 'scheduled') {
        console.log(`⏲ Not sent yet: it goes out at ${result.scheduledAt}`)
        console.log(`  Take it back with: pigeons agent cancel-scheduled ${agent} ${result.scheduledId}`)
        return
      }
      if (result.status !== 'held') {
        console.log(`✓ Sent ${result.id} from ${result.from}${attachments ? ` with ${attachments.length} file(s)` : ''}`)
        return
      }
      console.log(`⏸ ${result.message}`)
      console.log(`  Approval: ${result.approvalId}`)
      if (wait) await waitForDecision(result.approvalId, Number(timeout))
    }),
  )

const rulesCommand = agentCommand.command('rules').description('Allow or block contacts of an agent')

rulesCommand
  .command('list <agent>')
  .description('List the rules that apply to an agent. Use all for the rules that apply to every agent')
  .action(
    run(async (agent: string) => {
      const { data } = await api().get(rulesAt(agent))
      if (data.length === 0) console.log('No rules')
      for (const rule of data) {
        console.log(`${rule.id}  ${rule.action.padEnd(5)} ${rule.direction.padEnd(8)} ${rule.match}${rule.agentId ? '' : '  (every agent)'}`)
      }
    }),
  )

rulesCommand
  .command('add <agent>')
  .description('Add a rule. Use all as the agent for a rule that applies to every agent')
  .option('--allow <match>', 'Address, domain or agent to allow')
  .option('--block <match>', 'Address, domain or agent to block')
  .option('--direction <direction>', 'inbound, outbound or both', 'both')
  .action(
    run(async (agent: string, opts) => {
      if (Boolean(opts.allow) === Boolean(opts.block)) throw new Error('Give either --allow or --block')
      const rule = await api().post(rulesAt(agent), {
        action: opts.allow ? 'allow' : 'block',
        match: opts.allow ?? opts.block,
        direction: opts.direction,
      })
      console.log(`✓ ${rule.action} ${rule.match} (${rule.id})`)
    }),
  )

rulesCommand
  .command('remove <agent> <ruleId>')
  .description('Remove a rule. Use all as the agent for a rule that applies to every agent')
  .action(
    run(async (agent: string, id: string) => {
      await api().delete(`${rulesAt(agent)}/${encodeURIComponent(id)}`)
      console.log(`✓ Removed ${id}`)
    }),
  )
