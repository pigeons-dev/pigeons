import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import * as schema from '../db/schema.js'
import { createApp } from '../app.js'
import { generateApiKey } from '../utils/crypto.js'
import { generateId } from '../utils/id.js'
import type { Config } from '../config.js'
import type { Server } from 'node:http'

let server: Server
let baseUrl: string
let apiKey: string
const inboxId = generateId('inbox')

const config = {
  aws: { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' },
  fromEmail: 'test@example.com',
  port: 0,
  workerPollInterval: 1000,
  openTracking: false,
} as Config

async function listMessages(query: string) {
  const res = await fetch(`${baseUrl}/v1/inboxes/${inboxId}/messages?${query}`, { headers: { 'x-api-key': apiKey } })
  const body = (await res.json()) as { data: { id: string }[] }
  return body.data.map((message) => message.id).sort()
}

beforeAll(async () => {
  const db = drizzle(createClient({ url: ':memory:' }), { schema })
  await migrate(db, { migrationsFolder: 'drizzle' })

  const { full, prefix, hash } = generateApiKey()
  apiKey = full
  await db.insert(schema.apiKeys).values({ organizationId: 'org_default', id: generateId('apiKey'), name: 'Test', prefix, hash, scopes: null })
  await db.insert(schema.inboxes).values({ organizationId: 'org_default', id: inboxId, name: 'Filters', emailAddress: 'filters@mail.example.com' })

  for (const threadId of ['thr_one', 'thr_two']) {
    await db.insert(schema.threads).values({ organizationId: 'org_default', id: threadId, inboxId, subject: threadId, participants: [], messageCount: 0 })
  }
  const messages = [
    { id: 'imsg_a', threadId: 'thr_one', labels: ['billing', 'urgent'] },
    { id: 'imsg_b', threadId: 'thr_one', labels: ['billing'] },
    { id: 'imsg_c', threadId: 'thr_two', labels: null },
  ]
  for (const message of messages) {
    await db.insert(schema.inboxMessages).values({
      organizationId: 'org_default',
      ...message,
      inboxId,
      direction: 'inbound',
      from: 'sender@example.org',
      to: ['filters@mail.example.com'],
      subject: 'Test',
    })
  }

  const app = createApp(db, config)
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address()
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
      resolve()
    })
  })
})

afterAll(() => {
  server?.close()
})

describe('inbox message filters', () => {
  it('filters by thread with thread_id', async () => {
    expect(await listMessages('thread_id=thr_one')).toEqual(['imsg_a', 'imsg_b'])
    expect(await listMessages('thread_id=thr_two')).toEqual(['imsg_c'])
  })

  it('also accepts threadId, which SDK versions before 0.1.2 send', async () => {
    expect(await listMessages('threadId=thr_two')).toEqual(['imsg_c'])
  })

  it('filters by one label or by several that must all match', async () => {
    expect(await listMessages('label=billing')).toEqual(['imsg_a', 'imsg_b'])
    expect(await listMessages('labels=billing')).toEqual(['imsg_a', 'imsg_b'])
    expect(await listMessages('labels=billing,urgent')).toEqual(['imsg_a'])
    expect(await listMessages('labels=missing')).toEqual([])
  })

  it('returns everything without a filter', async () => {
    expect(await listMessages('')).toEqual(['imsg_a', 'imsg_b', 'imsg_c'])
  })
})
