import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import type { Server } from 'node:http'
import * as schema from '../../db/schema.js'
import { createApp } from '../../app.js'
import { createApiKeyRecord } from '../../services/api-key-service.js'
import type { Config } from '../../config.js'
import type { DB } from '../../db/index.js'

export const PLATFORM_KEY = `pgn_plat_${'t'.repeat(40)}`

export const singleConfig: Config = {
  aws: { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' },
  fromEmail: 'hello@operator.example',
  port: 0,
  databaseUrl: ':memory:',
  workerPollInterval: 10,
  openTracking: false,
}
export const multiConfig: Config = { ...singleConfig, platformKey: PLATFORM_KEY }

export interface Reply {
  status: number
  data: any
}

/** A running server on an in-memory database, with a key of the Default organization. */
export async function startServer(config: Config) {
  const db: DB = drizzle(createClient({ url: ':memory:' }), { schema })
  await migrate(db, { migrationsFolder: 'drizzle' })
  const { key: defaultKey } = await createApiKeyRecord(db, schema.DEFAULT_ORGANIZATION_ID, { name: 'Default' })

  const app = createApp(db, { ...config, rateLimits: unlimited })
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  // As in server.ts: a slow machine can take longer than Node's five seconds between two requests
  server.keepAliveTimeout = 75_000
  const { port } = server.address() as { port: number }

  async function call(key: string, method: string, path: string, body?: unknown, headers = {}): Promise<Reply> {
    const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method,
      headers: { 'x-api-key': key, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, data: text ? JSON.parse(text) : null }
  }

  return { db, call, url: `http://127.0.0.1:${port}`, defaultKey, close: () => server.close() }
}

const max = 1_000_000
const unlimited = {
  emails: max, domains: max, apiKeys: max, templates: max, contacts: max, inboxes: max, webhooks: max,
  campaigns: max, sequences: max, topics: max, agents: max,
}
