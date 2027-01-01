import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

export const auditCommand = new Command('audit')
  .description('Show who did what, and why messages were stopped')
  .option('--agent <agent>', 'Only about this agent')
  .option('--action <action>', 'Such as message.held or rule.created')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.agent) params.set('agent', opts.agent)
      if (opts.action) params.set('action', opts.action)
      const result = await createClient(resolveConfig()).get(`/v1/audit?${params}`)
      for (const entry of result.data) {
        console.log(`${entry.createdAt.slice(0, 19).replace('T', ' ')}  ${entry.action.padEnd(18)} ${(entry.target ?? '').padEnd(30)} ${entry.actor}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )
