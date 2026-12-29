import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'
import { waitForDecision } from './approvals.js'

export interface SlackMessage {
  id: string
  direction: 'inbound' | 'outbound'
  channel: string
  channelType: 'direct' | 'group' | 'channel'
  from: { id: string; name: string | null } | null
  text: string
  status: string
  slackTs: string | null
  thread: string | null
  createdAt: string
}

interface Connection {
  id: string
  status: 'creating' | 'install_needed' | 'connected' | 'disconnected'
  mode: 'socket' | 'http'
  appId: string | null
  team: { id: string; name: string | null } | null
  notify: { channelName: string; on: string[] } | null
  approvers: Array<{ id: string; name: string }>
  error: string | null
  installUrl?: string
}

const api = () => createClient(resolveConfig())
const at = (agent: string) => `/v1/agents/${encodeURIComponent(agent)}/slack`
const list = (value: string) => value.split(',').map((item) => item.trim()).filter(Boolean)

/** Asks for a token without showing it. Tokens are not options, because other programs can read a command line. */
function askSecret(question: string): Promise<string> {
  process.stdout.write(question)
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const reader = createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) })
  return new Promise((resolve, reject) => {
    let answered = false
    reader.once('line', (line) => {
      answered = true
      process.stdout.write('\n')
      reader.close()
      resolve(line.trim())
    })
    reader.once('close', () => answered || reject(new Error('Nothing was entered')))
  })
}

function show(connection: Connection) {
  console.log(`Status:    ${connection.status.replace('_', ' ')}${connection.error ? ` (${connection.error})` : ''}`)
  console.log(`Workspace: ${connection.team?.name ?? '-'}`)
  console.log(`App:       ${connection.appId ? `https://api.slack.com/apps/${connection.appId}` : '-'}`)
  console.log(`Events:    ${connection.mode === 'socket' ? 'Pigeons connects to Slack' : 'Slack calls Pigeons'}`)
  console.log(`Posts:     ${connection.notify ? `${connection.notify.on.join(', ')} in ${connection.notify.channelName}` : '-'}`)
  console.log(`Approvers: ${connection.approvers.map(({ name }) => name).join(', ') || '-'}`)
}

async function finish(agent: string, connection: Connection) {
  console.log('\nInstall the app in your workspace:')
  console.log(`  ${connection.installUrl}`)
  if (connection.mode === 'http') {
    console.log('\nAfter that it is connected. Check with: pigeons slack status ' + agent)
    return
  }
  console.log('\nOn that page, press Install, and copy the Bot User OAuth Token.')
  const botToken = process.env.PIGEONS_SLACK_BOT_TOKEN ?? (await askSecret('Bot token (xoxb-...): '))
  const { team } = await api().post<Connection>(`${at(agent)}/tokens`, { botToken })
  console.log(`✓ ${agent} is connected to ${team?.name}`)
}

export const slackCommand = new Command('slack').description('Give agents a Slack app of their own')

slackCommand
  .command('connect <agent>')
  .description('Create a Slack app for an agent. Asks for the tokens, or reads PIGEONS_SLACK_CONFIG_TOKEN and PIGEONS_SLACK_BOT_TOKEN')
  .option('--mode <mode>', 'socket: Pigeons connects to Slack. http: Slack calls Pigeons, which needs a public https address')
  .action(
    run(async (agent: string, opts) => {
      let configToken = process.env.PIGEONS_SLACK_CONFIG_TOKEN
      if (!configToken) {
        console.log('Create an app configuration token for your workspace, at the bottom of this page:')
        console.log('  https://api.slack.com/apps')
        console.log('It is used once to create the app, and not stored.\n')
        configToken = await askSecret('Access token (xoxe.xoxp-...): ')
      }
      const connection = await api().post<Connection>(at(agent), { configToken, mode: opts.mode })
      console.log(`✓ Created the Slack app of ${agent}`)
      await finish(agent, connection)
    }),
  )

slackCommand
  .command('install <agent>')
  .description('Get a new link to install the app, and finish connecting')
  .action(
    run(async (agent: string) => {
      const connection = await api().post<Connection>(`${at(agent)}/install-link`, {})
      if (connection.status === 'connected') console.log(`${agent} is already connected to ${connection.team?.name}`)
      else await finish(agent, connection)
    }),
  )

slackCommand
  .command('status <agent>')
  .description('Show the Slack app of an agent')
  .action(run(async (agent: string) => show(await api().get<Connection>(at(agent)))))

slackCommand
  .command('notify <agent>')
  .description('Post approvals and news in a channel. The app has to be invited there first')
  .option('--channel <channel>', 'Such as #agents, or none to stop')
  .option('--approver <people>', 'Who may press the approval buttons: names or ids, separated by commas', list)
  .option('--on <kinds>', 'What to post: approvals, email, tasks', list)
  .action(
    run(async (agent: string, opts) => {
      const { channel, approver: approvers, on } = opts
      if (!channel && !approvers && !on) throw new Error('Nothing to change. See pigeons slack notify --help')
      show(await api().patch<Connection>(at(agent), { channel: channel === 'none' ? null : channel, approvers, on }))
    }),
  )

slackCommand
  .command('send <agent> <to> <text>')
  .description('Write to a channel (#name), a person (@name), or answer a message (smg_...). With an agent key, use me')
  .option('--thread <ts>', 'Write in this thread')
  .option('--reason <reason>', 'Shown to the person who approves the message, if it has to be approved')
  .option('--wait', 'Wait for that approval. Exits with 0 sent, 10 rejected, 11 no answer yet, 12 expired')
  .option('--timeout <seconds>', 'How long to wait', '3600')
  .action(
    run(async (agent: string, to: string, text: string, opts) => {
      const result = await api().post(`${at(agent)}/messages`, { to, text, thread: opts.thread, reason: opts.reason })
      if (result.status === 'held') {
        console.log(`⏸ ${result.message}`)
        console.log(`  Approval: ${result.approvalId}`)
        if (opts.wait) await waitForDecision(result.approvalId, Number(opts.timeout))
      } else if (result.status === 'unknown') {
        console.log(`? Slack did not answer. ${result.id} may have been posted, so look before you send it again`)
      } else {
        console.log(`✓ Sent ${result.id}`)
      }
    }),
  )

slackCommand
  .command('messages <agent>')
  .description('List what people wrote to an agent in Slack, and what it wrote')
  .option('--direction <direction>', 'inbound or outbound')
  .option('--blocked', 'Messages that were kept from the agent')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (agent: string, opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.direction) params.set('direction', opts.direction)
      if (opts.blocked) params.set('blocked', 'true')
      const result = await api().get<{ data: SlackMessage[]; has_more: boolean }>(`${at(agent)}/messages?${params}`)
      if (result.data.length === 0) console.log('No messages found')
      for (const message of result.data) {
        const who = message.from ? (message.from.name ?? message.from.id) : message.channel
        console.log(`${message.direction === 'inbound' ? '←' : '→'} ${message.id}  ${who.padEnd(20)} ${message.text.replace(/\s+/g, ' ').slice(0, 60)}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

slackCommand
  .command('disconnect <agent>')
  .description('Remove the app from the workspace and forget its tokens')
  .action(
    run(async (agent: string) => {
      const { appId, uninstalled } = await api().delete<{ appId: string | null; uninstalled: boolean }>(at(agent))
      console.log(`✓ Disconnected ${agent}. Its tokens are deleted`)
      if (appId) console.log(`  ${uninstalled ? 'Delete the app itself' : 'The app may still be installed. Remove it'} at https://api.slack.com/apps/${appId}`)
    }),
  )
