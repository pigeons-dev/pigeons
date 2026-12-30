import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

export const webhooksCommand = new Command('webhooks').description('Manage webhooks')

webhooksCommand
  .command('create')
  .description('Create a webhook')
  // Not --url: that names the Pigeons instance on every command
  .requiredOption('--endpoint <url>', 'Where to send events. Must be https')
  .requiredOption('--events <events>', 'Comma-separated event types')
  .option('--agent <agent>', 'Only events of this agent')
  .action(async (opts) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const events = opts.events.split(',').map((e: string) => e.trim())
      const webhook = await client.post('/v1/webhooks', {
        url: opts.endpoint,
        events,
        agent: opts.agent,
      })
      console.log(`✓ Created webhook: ${webhook.id}`)
      console.log(`  URL:    ${webhook.url}`)
      console.log(`  Events: ${webhook.events.join(', ')}`)
      if (webhook.secret) console.log(`  Secret: ${webhook.secret}  (save it now, it verifies what you receive)`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

webhooksCommand
  .command('list')
  .description('List webhooks')
  .option('--limit <n>', 'Max results', '25')
  .action(async (opts) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const result = await client.get(`/v1/webhooks?limit=${opts.limit}`)
      if (result.data.length === 0) {
        console.log('No webhooks found')
        return
      }
      for (const wh of result.data) {
        const status = wh.status === 'active' ? '✓' : '✗'
        console.log(`${status} ${wh.id}  ${wh.url.padEnd(45)} ${wh.events.join(', ')}`)
      }
      if (result.hasMore) console.log(`\n  ... more results available`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

webhooksCommand
  .command('get <id>')
  .description('Get webhook details')
  .action(async (id) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const wh = await client.get(`/v1/webhooks/${encodeURIComponent(id)}`)
      console.log(`ID:       ${wh.id}`)
      console.log(`URL:      ${wh.url}`)
      console.log(`Status:   ${wh.status}`)
      console.log(`Events:   ${wh.events.join(', ')}`)
      console.log(`Failures: ${wh.failureCount ?? 0}${wh.failingSince ? ` since ${wh.failingSince}` : ''}`)
      if (wh.lastTriggeredAt) {
        console.log(`Last triggered: ${wh.lastTriggeredAt}`)
      }
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

webhooksCommand
  .command('delete <id>')
  .description('Delete a webhook')
  .action(async (id) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      await client.delete(`/v1/webhooks/${encodeURIComponent(id)}`)
      console.log(`✓ Deleted webhook: ${id}`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

webhooksCommand
  .command('rotate-secret <id>')
  .description('Give a webhook a new secret. It is shown once, and the old one keeps signing deliveries too for 24 hours')
  .action(
    run(async (id: string) => {
      const webhook = await createClient(resolveConfig()).post(`/v1/webhooks/${encodeURIComponent(id)}/rotate-secret`, {})
      console.log(`✓ New secret for ${webhook.id}. Save it now, it is not shown again:`)
      console.log(`  ${webhook.secret}`)
      console.log(`  Deliveries are signed with the old secret too until ${webhook.previousSecretExpiresAt}`)
    }),
  )

webhooksCommand
  .command('deliveries <id>')
  .description('List what was sent to a webhook and how it answered')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (id: string, opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      const result = await createClient(resolveConfig()).get(`/v1/webhooks/${encodeURIComponent(id)}/deliveries?${params}`)
      if (result.data.length === 0) console.log('No deliveries')
      for (const delivery of result.data) {
        console.log(`${delivery.id}  ${delivery.eventType.padEnd(24)} ${delivery.responseStatus ?? 'no answer'}  ${delivery.createdAt}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

webhooksCommand
  .command('replay <id> <deliveryId>')
  .description('Send a delivery again')
  .action(
    run(async (id: string, deliveryId: string) => {
      const path = `/v1/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/replay`
      await createClient(resolveConfig()).post(path, {})
      console.log(`✓ Queued ${deliveryId}`)
    }),
  )
