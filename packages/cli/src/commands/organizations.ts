import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'
import { showSending, type Sending } from './sending.js'

interface Organization {
  id: string
  name: string
  externalId: string | null
  status: 'active' | 'suspended'
  defaultDomain: string | null
  fromEmail: string | null
  dailyRecipientLimit: number | null
}

/** These commands manage every organization on a server, so they use the platform key and never the saved one. */
function platform() {
  const apiKey = process.env.PIGEONS_PLATFORM_KEY
  if (!apiKey) throw new Error('Set PIGEONS_PLATFORM_KEY to the platform key of the server')
  return createClient(resolveConfig({ apiKey }))
}

const at = (id: string) => `/v1/organizations/${encodeURIComponent(id)}`

function show(organization: Organization) {
  console.log(`Name:           ${organization.name}`)
  console.log(`ID:             ${organization.id}`)
  console.log(`External ID:    ${organization.externalId ?? '-'}`)
  console.log(`Status:         ${organization.status}`)
  console.log(`Default domain: ${organization.defaultDomain ?? '-'}`)
  console.log(`Default sender: ${organization.fromEmail ?? '-'}`)
  console.log(`Daily limit:    ${organization.dailyRecipientLimit === null ? 'none' : `${organization.dailyRecipientLimit} outside recipients`}`)
}

export const orgCommand = new Command('org')
  .alias('orgs')
  .description('Manage the organizations on a server (needs PIGEONS_PLATFORM_KEY)')

orgCommand
  .command('create <name>')
  .description('Create an organization and its first admin key. The key is shown once')
  .option('--external-id <id>', 'Your own id for it')
  .option('--daily-limit <recipients>', 'Recipients outside its own domains it may write to in a day (200 when left out)')
  .action(
    run(async (name: string, { dailyLimit, ...opts }) => {
      const limit = dailyLimit === undefined ? {} : { dailyRecipientLimit: dailyLimit === 'none' ? null : Number(dailyLimit) }
      const organization = await platform().post<Organization & { apiKey: string }>('/v1/organizations', { name, ...opts, ...limit })
      console.log(`✓ Created ${organization.name} (${organization.id}). Save its admin key now, it is not shown again:`)
      console.log(`  ${organization.apiKey}`)
    }),
  )

orgCommand
  .command('list')
  .description('List organizations')
  .option('--external-id <id>', 'Find one by your own id')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.externalId) params.set('external_id', opts.externalId)
      const result = await platform().get<{ data: Organization[]; has_more: boolean }>(`/v1/organizations?${params}`)
      for (const organization of result.data) {
        console.log(`${organization.status === 'active' ? '✓' : '⏸'} ${organization.id}  ${organization.name}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

orgCommand
  .command('get <id>')
  .description('Show an organization')
  .action(run(async (id: string) => show(await platform().get<Organization>(at(id)))))

for (const [verb, status, effect] of [
  ['suspend', 'suspended', 'Its keys stop working and its queued email waits'],
  ['resume', 'active', 'Its keys work again and its queued email is sent'],
] as const) {
  orgCommand
    .command(`${verb} <id>`)
    .description(`${verb === 'suspend' ? 'Suspend' : 'Resume'} an organization. ${effect}`)
    .action(run(async (id: string) => show(await platform().patch<Organization>(at(id), { status }))))
}

orgCommand
  .command('sending <id>')
  .description('See whether an organization may send email, and how its mail has fared')
  .action(run(async (id: string) => showSending(await platform().get<Sending>(`${at(id)}/sending`))))

for (const verb of ['pause', 'resume'] as const) {
  orgCommand
    .command(`${verb}-sending <id>`)
    .description(verb === 'pause' ? 'Stop all email an organization sends. Its keys go on working' : 'Let a paused organization send again. Its bounces and complaints are counted afresh')
    .action(run(async (id: string) => showSending(await platform().post<Sending>(`${at(id)}/sending/${verb}`, {}))))
}

orgCommand
  .command('limit <id> <recipients>')
  .description('Set how many recipients outside its own domains an organization may write to in a day. "none" takes the limit away')
  .action(
    run(async (id: string, recipients: string) => {
      const dailyRecipientLimit = recipients === 'none' ? null : Number(recipients)
      if (dailyRecipientLimit !== null && (!Number.isInteger(dailyRecipientLimit) || dailyRecipientLimit < 0)) throw new Error('Give a whole number, or "none"')
      show(await platform().patch<Organization>(at(id), { dailyRecipientLimit }))
    }),
  )

orgCommand
  .command('delete <id>')
  .description('Delete an organization and everything in it')
  .requiredOption('--confirm <id>', 'The same id again, because this cannot be undone')
  .action(
    run(async (id: string, opts) => {
      await platform().delete(`${at(id)}?confirm=${encodeURIComponent(opts.confirm)}`)
      console.log(`✓ Deleted ${id}`)
    }),
  )

orgCommand
  .command('create-key <id>')
  .description('Create another admin key for an organization. It is shown once')
  .requiredOption('--name <name>', 'What the key is for')
  .action(
    run(async (id: string, opts) => {
      const key = await platform().post(`${at(id)}/api-keys`, { name: opts.name })
      console.log(`✓ Created key ${key.id}. Save it now, it is not shown again:`)
      console.log(`  ${key.key}`)
    }),
  )
