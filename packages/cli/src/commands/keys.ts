import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

const api = () => createClient(resolveConfig())

export const keyCommand = new Command('key').alias('keys').description('Manage API keys')

keyCommand
  .command('create')
  .description('Create an API key. It is shown once')
  .requiredOption('--name <name>', 'What the key is for')
  .option('--agent <agent>', 'Make a key that acts as this agent and can do nothing else')
  .option('--scopes <scopes>', 'Comma-separated scopes. Left out, the key can do everything in the organization')
  .option('--expires-at <time>', 'ISO 8601 time after which the key stops working')
  .option('--read-only', 'Make a key that reads and changes nothing')
  .action(
    run(async (opts) => {
      const key = await api().post('/v1/api-keys', {
        name: opts.name,
        agent: opts.agent,
        readOnly: opts.readOnly,
        scopes: opts.scopes?.split(',').map((scope: string) => scope.trim()),
        expiresAt: opts.expiresAt,
      })
      console.log(`✓ Created key ${key.id}. Save it now, it is not shown again:`)
      console.log(`  ${key.key}`)
    }),
  )

keyCommand
  .command('list')
  .description('List API keys')
  .action(
    run(async () => {
      const { data } = await api().get('/v1/api-keys')
      for (const key of data) {
        const does = key.kind === 'agent' ? `agent ${key.agentId}` : (key.scopes?.join(', ') ?? 'full access')
        console.log(`${key.id}  ${`${key.prefix}...`.padEnd(16)} ${key.name.padEnd(25)} ${does}`)
      }
    }),
  )

keyCommand
  .command('revoke <id>')
  .description('Revoke an API key. It stops working at once')
  .action(
    run(async (id: string) => {
      await api().delete(`/v1/api-keys/${encodeURIComponent(id)}`)
      console.log(`✓ Revoked ${id}`)
    }),
  )
