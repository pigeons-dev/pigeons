import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

interface Agent {
  id: string
  handle: string
  name: string
  description: string | null
  labels: string[]
  status: 'active' | 'paused'
  email: { address: string; inboxId: string } | null
}

const api = () => createClient(resolveConfig())
const at = (agent: string) => `/v1/agents/${encodeURIComponent(agent)}`
const list = (value: string) => value.split(',').map((item) => item.trim()).filter(Boolean)

function show(agent: Agent) {
  console.log(`Handle:      ${agent.handle}`)
  console.log(`ID:          ${agent.id}`)
  console.log(`Name:        ${agent.name}`)
  console.log(`Email:       ${agent.email?.address ?? '-'}`)
  console.log(`Status:      ${agent.status}`)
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
  .action(
    run(async (agent: string, opts) => {
      if (Object.keys(opts).length === 0) throw new Error('Nothing to change. See pigeons agent update --help')
      show(await api().patch<Agent>(at(agent), opts))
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
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.direction) params.set('direction', opts.direction)
      const result = await api().get(`${at(agent)}/messages?${params}`)
      if (result.data.length === 0) console.log('No messages found')
      for (const message of result.data) {
        console.log(`${message.direction === 'inbound' ? '←' : '→'} ${message.id}  ${message.from.padEnd(30)} ${message.subject ?? ''}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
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
  .action(
    run(async (agent: string, opts) => {
      const message = await api().post(`${at(agent)}/messages`, opts)
      console.log(`✓ Sent ${message.id} from ${message.from}`)
    }),
  )
