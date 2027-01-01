import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema.js'
import { createApp } from '../app.js'
import { generateId } from '../utils/id.js'
import { unsubscribeHeaders, unsubscribeUrl } from '../services/unsubscribe.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'
import type { Server } from 'node:http'

let db: DB
let server: Server
let baseUrl: string

const config = {
  aws: { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' },
  fromEmail: 'news@example.com',
  port: 0,
  workerPollInterval: 1000,
  openTracking: false,
  baseUrl: 'https://pigeons.example.com/',
} as Config

async function createContact(email: string) {
  const id = generateId('contact')
  await db.insert(schema.contacts).values({ organizationId: 'org_default', id, email })
  const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, id))
  return contact
}

async function reload(id: string) {
  const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, id))
  return contact
}

beforeAll(async () => {
  const client = createClient({ url: ':memory:' })
  db = drizzle(client, { schema })
  await migrate(db, { migrationsFolder: 'drizzle' })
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

describe('unsubscribe links', () => {
  it('gives each contact a stable link with a random token', async () => {
    const contact = await createContact('link@example.com')
    const first = await unsubscribeUrl(db, config, contact)
    const second = await unsubscribeUrl(db, config, await reload(contact.id))
    expect(first).toMatch(/^https:\/\/pigeons\.example\.com\/v1\/u\/[A-Za-z0-9_-]{32}$/)
    expect(second).toBe(first)
    expect(first).not.toContain('link@example.com')

    const other = await unsubscribeUrl(db, config, await createContact('other@example.com'))
    expect(other).not.toBe(first)
  })

  it('adds the topic to the link', async () => {
    const contact = await createContact('topic-link@example.com')
    expect(await unsubscribeUrl(db, config, contact, 'top_123')).toMatch(/\?topic=top_123$/)
  })

  it('offers one-click unsubscribe only when there is an https link', async () => {
    expect(unsubscribeHeaders('https://pigeons.example.com/v1/u/abc', 'news@example.com')).toEqual({
      'List-Unsubscribe': '<https://pigeons.example.com/v1/u/abc>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })
    expect(unsubscribeHeaders(null, 'news@example.com', 'top_1')).toEqual({
      'List-Unsubscribe': '<mailto:unsubscribe+top_1@example.com?subject=unsubscribe>',
    })

    const contact = await createContact('no-base@example.com')
    expect(await unsubscribeUrl(db, { ...config, baseUrl: undefined }, contact)).toBeNull()
    expect(await unsubscribeUrl(db, { ...config, baseUrl: 'http://localhost:3891' }, contact)).toBeNull()
  })
})

describe('public unsubscribe endpoint', () => {
  async function tokenFor(email: string) {
    const contact = await createContact(email)
    const url = await unsubscribeUrl(db, config, contact)
    return { contact, token: url!.split('/v1/u/')[1] }
  }

  it('unsubscribes with a one-click POST and no API key', async () => {
    const { contact, token } = await tokenFor('oneclick@example.com')
    const res = await fetch(`${baseUrl}/v1/u/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })
    expect(res.status).toBe(200)
    const updated = await reload(contact.id)
    expect(updated.unsubscribed).toBe(true)
    expect(updated.unsubscribedAt).toBeTruthy()
  })

  it('does not unsubscribe on GET, so link scanners cannot do it', async () => {
    const { contact, token } = await tokenFor('scanner@example.com')
    const res = await fetch(`${baseUrl}/v1/u/${token}`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<form method="post">')
    expect((await reload(contact.id)).unsubscribed).toBe(false)
  })

  it('unsubscribes from one topic when the link names it', async () => {
    const topicId = generateId('subscriptionTopic')
    await db.insert(schema.subscriptionTopics).values({ organizationId: 'org_default', id: topicId, name: `Topic ${topicId}` })
    const { contact, token } = await tokenFor('topic@example.com')

    const res = await fetch(`${baseUrl}/v1/u/${token}?topic=${topicId}`, { method: 'POST' })
    expect(res.status).toBe(200)
    const updated = await reload(contact.id)
    expect(updated.unsubscribedTopics).toEqual([topicId])
    expect(updated.unsubscribed).toBe(false)
  })

  it('returns 404 for an unknown token', async () => {
    const res = await fetch(`${baseUrl}/v1/u/not-a-real-token`, { method: 'POST' })
    expect(res.status).toBe(404)
  })
})
