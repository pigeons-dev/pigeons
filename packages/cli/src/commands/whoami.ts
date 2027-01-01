import { Command } from 'commander'
import { resolveConfig, getConfigPath } from '../config.js'
import { createClient } from '../client.js'

export const whoamiCommand = new Command('whoami')
  .description('Show the connection, and what the API key may do')
  .action(async () => {
    const config = resolveConfig()
    console.log(`URL:          ${config.url}`)
    console.log(`API key:      ${config.apiKey.slice(0, 12)}...`)
    console.log(`Config:       ${getConfigPath()}`)

    const client = createClient(config)
    try {
      const key = await client.get('/v1/api-keys/self')
      console.log(`Key type:     ${key.kind}`)
      if (key.kind === 'platform') return
      const organization = await client.get('/v1/organization')
      console.log(`Organization: ${organization.name} (${organization.id})`)
      if (key.kind === 'agent') {
        const agent = await client.get('/v1/agents/me')
        console.log(`Agent:        ${agent.handle}${agent.email ? ` <${agent.email.address}>` : ''}`)
      } else {
        console.log(`Scopes:       ${key.scopes?.join(', ') ?? 'full access'}`)
      }
    } catch (err) {
      // An older server does not know these endpoints. The connection itself is still worth showing.
      console.log(`Key type:     unknown (${err instanceof Error ? err.message : err})`)
    }
  })
