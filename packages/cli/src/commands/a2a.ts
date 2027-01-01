import { Command } from 'commander'
import { askSecret } from '../ask.js'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

interface Contact {
  id: string
  name: string
  description: string | null
  invited: boolean
  cardUrl: string | null
  key?: string
}

interface Settings {
  enabled: boolean
  cardUrl: string | null
  contacts: Contact[]
}

const api = () => createClient(resolveConfig())
const at = (agent: string) => `/v1/agents/${encodeURIComponent(agent)}/a2a`

function show(agent: string, settings: Settings) {
  console.log(`Reachable from outside: ${settings.enabled ? 'yes, for invited agents' : 'no'}`)
  if (settings.cardUrl) console.log(`Card: ${settings.cardUrl}`)
  for (const contact of settings.contacts) {
    const can = [contact.invited && `may give ${agent} tasks`, contact.cardUrl && `gets tasks from ${agent}`].filter(Boolean).join(', ')
    console.log(`  ${contact.name.padEnd(25)} ${can}`)
  }
}

/** What the other side needs, once: the address of the card and the key. */
async function handOver(agent: string, contact: Contact) {
  const { cardUrl } = await api().get<Settings>(at(agent))
  console.log('  Send them these two, over a channel you trust. The key is not shown again:')
  console.log(`  Card: ${cardUrl ?? `(run: pigeons a2a enable ${agent})`}`)
  console.log(`  Key:  ${contact.key}`)
}

export const a2aCommand = new Command('a2a').description('Exchange tasks with agents on other servers, over the A2A protocol')

a2aCommand
  .command('status <agent>')
  .description('Show the address of an agent, and the outside agents it knows')
  .action(run(async (agent: string) => show(agent, await api().get<Settings>(at(agent)))))

a2aCommand
  .command('enable <agent>')
  .description('Make an agent reachable from other servers, for the agents you invite')
  .action(run(async (agent: string) => show(agent, await api().patch<Settings>(at(agent), { enabled: true }))))

a2aCommand
  .command('disable <agent>')
  .description('Make an agent unreachable from other servers')
  .action(run(async (agent: string) => show(agent, await api().patch<Settings>(at(agent), { enabled: false }))))

a2aCommand
  .command('invite <agent> <name>')
  .description('Let an outside agent give yours tasks. The name is what you call it')
  .action(
    run(async (agent: string, name: string) => {
      const contact = await api().post<Contact>(`${at(agent)}/contacts`, { name, invite: true })
      console.log(`✓ Invited ${name}`)
      await handOver(agent, contact)
    }),
  )

a2aCommand
  .command('add <agent> <name>')
  .description('Let your agent give tasks to an outside agent. Asks for the key, or reads PIGEONS_A2A_KEY')
  .requiredOption('--card <url>', 'Address of its agent card')
  .option('--no-key', 'It needs no key')
  .action(
    run(async (agent: string, name: string, opts) => {
      const key = opts.key ? (process.env.PIGEONS_A2A_KEY ?? (await askSecret(`Key for ${name}: `))) : undefined
      await api().post<Contact>(`${at(agent)}/contacts`, { name, cardUrl: opts.card, key })
      console.log(`✓ ${agent} can now give ${name} tasks: pigeons task send ${name} "..." --as ${agent}`)
    }),
  )

a2aCommand
  .command('new-key <agent> <name>')
  .description('Give an invited agent a new key. The old one stops working at once')
  .action(
    run(async (agent: string, name: string) => {
      const contact = await api().post<Contact>(`${at(agent)}/contacts/${encodeURIComponent(name)}/key`, {})
      console.log(`✓ New key for ${name}`)
      await handOver(agent, contact)
    }),
  )

a2aCommand
  .command('remove <agent> <name>')
  .description('End the contact with an outside agent, and cancel the open tasks')
  .action(
    run(async (agent: string, name: string) => {
      await api().delete(`${at(agent)}/contacts/${encodeURIComponent(name)}`)
      console.log(`✓ Removed ${name}`)
    }),
  )
