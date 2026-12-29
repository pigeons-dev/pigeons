import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import * as schema from '../db/schema.js'
import { createApp } from '../app.js'
import { generateApiKey } from '../utils/crypto.js'
import { generateId } from '../utils/id.js'
import { canGrant, grants, normalizeScopes, scopedInboxIds } from '../utils/scopes.js'
import type { Config } from '../config.js'
import type { Server } from 'node:http'

describe('scope rules', () => {
  it('treats missing scopes as full access and an empty list as none', () => {
    expect(grants(null, 'contacts', 'write')).toBe(true)
    expect(grants([], 'contacts', 'read')).toBe(false)
    expect(grants(['*'], 'api_keys', 'write')).toBe(true)
  })

  it('separates read from write', () => {
    expect(grants(['contacts:read'], 'contacts', 'read')).toBe(true)
    expect(grants(['contacts:read'], 'contacts', 'write')).toBe(false)
    expect(grants(['contacts:write'], 'contacts', 'read')).toBe(false)
    expect(grants(['contacts'], 'contacts', 'write')).toBe(true)
    expect(grants(['emails:send'], 'emails', 'write')).toBe(true)
    expect(grants(['contacts'], 'emails', 'read')).toBe(false)
  })

  it('normalizes spellings and rejects unknown scopes', () => {
    expect(normalizeScopes(['contacts.read', 'emails', 'inbox:inb_abc123'])).toEqual({
      scopes: ['contacts:read', 'emails', 'inbox:inb_abc123'],
    })
    expect(normalizeScopes(['send'])).toEqual({ invalid: 'send' })
    expect(normalizeScopes(['contacts:delete'])).toEqual({ invalid: 'contacts:delete' })
    expect(normalizeScopes(['contacts:send'])).toEqual({ invalid: 'contacts:send' })
    expect(normalizeScopes(['inbox:../api-keys'])).toEqual({ invalid: 'inbox:../api-keys' })
  })

  it('never lets a key grant more than it has', () => {
    expect(canGrant(null, null)).toBe(true)
    expect(canGrant(['*'], null)).toBe(true)
    expect(canGrant(['api_keys', 'contacts:read'], null)).toBe(false)
    expect(canGrant(['api_keys', 'contacts:read'], ['*'])).toBe(false)
    expect(canGrant(['api_keys', 'contacts:read'], ['contacts'])).toBe(false)
    expect(canGrant(['api_keys', 'contacts:read'], ['contacts:read'])).toBe(true)
    expect(canGrant(['api_keys', 'inboxes'], ['inbox:inb_abc'])).toBe(true)
    expect(canGrant(['api_keys', 'inbox:inb_abc'], ['inbox:inb_other'])).toBe(false)
  })

  it('lists the inboxes a key is limited to', () => {
    expect([...scopedInboxIds(['inbox:inb_a', 'contacts', 'inbox:inb_b'])]).toEqual(['inb_a', 'inb_b'])
    expect(scopedInboxIds(null).size).toBe(0)
  })
})

describe('scopes over the API', () => {
  let server: Server
  let baseUrl: string
  let adminKey: string
  let inboxA: string
  let inboxB: string

  const config = {
    aws: { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' },
    fromEmail: 'test@example.com',
    port: 0,
    databaseUrl: ':memory:',
    workerPollInterval: 1000,
    openTracking: false,
  } as Config

  async function call(key: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, data: (await res.json()) as any }
  }

  async function keyWith(scopes: string[]) {
    const { status, data } = await call(adminKey, 'POST', '/v1/api-keys', { name: scopes.join(','), scopes })
    expect(status).toBe(201)
    return data.key as string
  }

  beforeAll(async () => {
    const client = createClient({ url: ':memory:' })
    const db = drizzle(client, { schema })
    await migrate(db, { migrationsFolder: 'drizzle' })

    const { full, prefix, hash } = generateApiKey()
    adminKey = full
    await db.insert(schema.apiKeys).values({ organizationId: 'org_default', id: generateId('apiKey'), name: 'Admin', prefix, hash, scopes: null })

    const app = createApp(db, config)
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address()
        baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
        resolve()
      })
    })

    inboxA = (await call(adminKey, 'POST', '/v1/inboxes', { name: 'A', emailAddress: 'a@mail.example.com' })).data.id
    inboxB = (await call(adminKey, 'POST', '/v1/inboxes', { name: 'B', emailAddress: 'b@mail.example.com' })).data.id
  })

  afterAll(() => {
    server?.close()
  })

  it('a read-only key can read but not write', async () => {
    const key = await keyWith(['contacts:read'])
    expect((await call(key, 'GET', '/v1/contacts')).status).toBe(200)
    const write = await call(key, 'POST', '/v1/contacts', { email: 'x@example.com' })
    expect(write.status).toBe(403)
    expect(write.data.error.type).toBe('permission_error')
    expect((await call(key, 'GET', '/v1/templates')).status).toBe(403)
  })

  it('rejects unknown and empty scopes when a key is created', async () => {
    expect((await call(adminKey, 'POST', '/v1/api-keys', { name: 'bad', scopes: ['send'] })).status).toBe(400)
    expect((await call(adminKey, 'POST', '/v1/api-keys', { name: 'empty', scopes: [] })).status).toBe(400)
  })

  it('a scoped key cannot create a key with more access than it has', async () => {
    const key = await keyWith(['api_keys', 'contacts:read'])
    expect((await call(key, 'POST', '/v1/api-keys', { name: 'full' })).status).toBe(403)
    expect((await call(key, 'POST', '/v1/api-keys', { name: 'star', scopes: ['*'] })).status).toBe(403)
    expect((await call(key, 'POST', '/v1/api-keys', { name: 'more', scopes: ['contacts'] })).status).toBe(403)
    expect((await call(key, 'POST', '/v1/api-keys', { name: 'same', scopes: ['contacts:read'] })).status).toBe(201)
  })

  it('a key limited to one inbox only reaches that inbox', async () => {
    const key = await keyWith([`inbox:${inboxA}`])

    const list = await call(key, 'GET', '/v1/inboxes')
    expect(list.status).toBe(200)
    expect(list.data.data.map((inbox: any) => inbox.id)).toEqual([inboxA])

    expect((await call(key, 'GET', `/v1/inboxes/${inboxA}`)).status).toBe(200)
    expect((await call(key, 'GET', `/v1/inboxes/${inboxA}/messages`)).status).toBe(200)
    expect((await call(key, 'GET', `/v1/inboxes/${inboxA}/threads`)).status).toBe(200)

    expect((await call(key, 'GET', `/v1/inboxes/${inboxB}`)).status).toBe(403)
    expect((await call(key, 'GET', `/v1/inboxes/${inboxB}/messages`)).status).toBe(403)
    expect((await call(key, 'POST', `/v1/inboxes/${inboxB}/messages`, { to: 'x@example.com', subject: 's', text: 't' })).status).toBe(403)
  })

  it('a key limited to one inbox cannot manage inboxes or use other resources', async () => {
    const key = await keyWith([`inbox:${inboxA}`])
    expect((await call(key, 'POST', '/v1/inboxes', { name: 'C', emailAddress: 'c@mail.example.com' })).status).toBe(403)
    expect((await call(key, 'PATCH', `/v1/inboxes/${inboxA}`, { name: 'renamed' })).status).toBe(403)
    expect((await call(key, 'DELETE', `/v1/inboxes/${inboxA}`)).status).toBe(403)
    expect((await call(key, 'POST', `/v1/inboxes/${inboxA}/pause`)).status).toBe(403)
    expect((await call(key, 'GET', '/v1/contacts')).status).toBe(403)
    expect((await call(key, 'POST', '/v1/emails', { to: 'x@example.com', subject: 's', text: 't' })).status).toBe(403)
  })

  it('an invalid key is still a 401', async () => {
    expect((await call('pgn_not-a-real-key', 'GET', '/v1/contacts')).status).toBe(401)
  })
})
