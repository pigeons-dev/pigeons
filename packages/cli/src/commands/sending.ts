import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

export interface Sending {
  status: 'active' | 'paused'
  pausedReason: 'bounce_rate' | 'complaint_rate' | 'operator' | null
  pausedAt: string | null
  dailyRecipientLimit: number | null
  today: { recipients: number; outsideRecipients: number }
  lastDays: { days: number; recipients: number; outsideRecipients: number; bounces: number; complaints: number; bounceRate: number; complaintRate: number }
  thresholds: { minimumRecipients: number; bounceRate: { warn: number; pause: number }; complaintRate: { warn: number; pause: number } }
}

interface Suppression {
  id: string
  address: string
  reason: 'bounce' | 'complaint' | 'manual'
  detail: string | null
  createdAt: string
}

const percent = (share: number) => `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}%`
const WHY = { bounce_rate: 'too much of its mail bounced', complaint_rate: 'too much of its mail was reported as spam', operator: 'an operator paused it' }

export function showSending(sending: Sending) {
  const { lastDays: last, thresholds } = sending
  console.log(`Sending:     ${sending.status === 'paused' ? `paused since ${sending.pausedAt}, because ${WHY[sending.pausedReason ?? 'operator']}` : 'active'}`)
  console.log(`Today:       ${sending.today.recipients} recipients, ${sending.today.outsideRecipients} of them outside your domains`)
  console.log(`Daily limit: ${sending.dailyRecipientLimit === null ? 'none' : `${sending.dailyRecipientLimit} outside recipients`}`)
  console.log(`Last ${last.days} days: ${last.outsideRecipients} recipients outside your domains, ${last.bounces} bounced (${percent(last.bounceRate)}), ${last.complaints} reported as spam (${percent(last.complaintRate)})`)
  console.log(
    `Paused at:   ${percent(thresholds.bounceRate.pause)} bounced or ${percent(thresholds.complaintRate.pause)} reported as spam, once ${thresholds.minimumRecipients} outside recipients were written to`,
  )
}

const api = () => createClient(resolveConfig())

export const sendingCommand = new Command('sending')
  .description('See whether this organization may send email, and how its mail has fared')
  .action(run(async () => showSending(await api().get<Sending>('/v1/organization/sending'))))

for (const [verb, effect] of [
  ['pause', 'Nothing is sent until it is resumed'],
  ['resume', 'Bounces and complaints are counted afresh'],
] as const) {
  sendingCommand
    .command(verb)
    .description(`${verb === 'pause' ? 'Pause' : 'Resume'} all email this organization sends. ${effect}. On a server with several organizations, use: pigeons org ${verb}-sending`)
    .action(run(async () => showSending(await api().post<Sending>(`/v1/organization/sending/${verb}`, {}))))
}

export const suppressionsCommand = new Command('suppressions')
  .alias('suppression')
  .description('The addresses this organization no longer writes to. Bounces and spam reports add to it by themselves')

suppressionsCommand
  .command('list')
  .description('List suppressed addresses, newest first')
  .option('--reason <reason>', 'Only bounce, complaint or manual')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.reason) params.set('reason', opts.reason)
      const result = await api().get<{ data: Suppression[]; has_more: boolean }>(`/v1/suppressions?${params}`)
      if (result.data.length === 0) console.log('No suppressed addresses')
      for (const entry of result.data) {
        console.log(`  ${entry.address.padEnd(40)} ${entry.reason.padEnd(10)} ${entry.createdAt.slice(0, 10)}${entry.detail ? `  ${entry.detail}` : ''}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

suppressionsCommand
  .command('add <address>')
  .description('Stop writing to an address')
  .option('--note <text>', 'Why, for whoever reads the list later')
  .action(
    run(async (address: string, opts) => {
      const entry = await api().post<Suppression>('/v1/suppressions', { address, ...(opts.note ? { note: opts.note } : {}) })
      console.log(`✓ Nothing is sent to ${entry.address} any more`)
    }),
  )

suppressionsCommand
  .command('remove <address>')
  .description('Write to an address again. If it bounces once more it comes back on the list, and counts against the organization')
  .action(
    run(async (address: string) => {
      await api().delete(`/v1/suppressions/${encodeURIComponent(address)}`)
      console.log(`✓ ${address} can be written to again`)
    }),
  )
