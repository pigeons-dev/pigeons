import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())

import { startServer, singleConfig } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'

type Server = Awaited<ReturnType<typeof startServer>>
let server: Server
const as = (key: string) => (method: string, path: string, body?: unknown) => server.call(key, method, path, body)
let admin: ReturnType<typeof as>

beforeAll(async () => {
  server = await startServer(singleConfig)
  admin = as(server.defaultKey)
})
afterAll(() => server.close())

async function agentKey(agent: string) {
  const reply = await admin('POST', '/api-keys', { name: `${agent} runtime`, agent })
  expect(reply.status).toBe(201)
  return reply.data as { id: string; key: string; kind: string; agentId: string }
}

describe('agents', () => {
  it('are created with their mailbox', async () => {
    const { status, data } = await admin('POST', '/agents', {
      handle: 'atlas', name: 'Atlas', description: 'Answers billing questions.', labels: ['support'], email: 'Atlas@Example.com',
    })
    expect(status).toBe(201)
    expect(data).toMatchObject({
      organizationId: 'org_default', handle: 'atlas', name: 'Atlas', labels: ['support'], status: 'active',
      email: { address: 'atlas@example.com' },
    })
    expect(data.id).toMatch(/^agt_/)
    const inbox = await admin('GET', `/inboxes/${data.email.inboxId}`)
    expect(inbox.data).toMatchObject({ emailAddress: 'atlas@example.com', agentId: data.id })
  })

  it('can be created without a mailbox and given one later', async () => {
    const { data } = await admin('POST', '/agents', { handle: 'quiet' })
    expect(data).toMatchObject({ name: 'quiet', email: null, labels: [] })
    const send = await admin('POST', '/agents/quiet/messages', { to: 'a@example.com', subject: 'S', text: 'T' })
    expect([send.status, send.data.error.code]).toEqual([422, 'no_mailbox'])

    const updated = await admin('PATCH', '/agents/quiet', { email: 'quiet@example.com' })
    expect(updated.data.email.address).toBe('quiet@example.com')
    const changed = await admin('PATCH', '/agents/quiet', { email: 'other@example.com' })
    expect([changed.status, changed.data.error.code]).toEqual([422, 'address_fixed'])
  })

  it('are found by handle or id, and can be renamed', async () => {
    const { data } = await admin('POST', '/agents', { handle: 'before' })
    expect((await admin('PATCH', '/agents/before', { handle: 'after' })).data.id).toBe(data.id)
    expect((await admin('GET', '/agents/after')).data.id).toBe(data.id)
    expect((await admin('GET', `/agents/${data.id}`)).data.handle).toBe('after')
    expect((await admin('GET', '/agents/before')).status).toBe(404)
  })

  it.each(['A', 'a', 'Atlas', '1st', 'has space', 'under_score', 'me', 'x'.repeat(41), '-dash'])(
    'refuse the handle %s',
    async (handle) => {
      const { status, data } = await admin('POST', '/agents', { handle })
      expect([status, data.error.code]).toEqual([400, 'invalid_handle'])
    },
  )

  it('refuse a handle or an address that is taken', async () => {
    const handle = await admin('POST', '/agents', { handle: 'atlas' })
    expect([handle.status, handle.data.error.code]).toEqual([409, 'handle_taken'])
    const renamed = await admin('PATCH', '/agents/quiet', { handle: 'atlas' })
    expect([renamed.status, renamed.data.error.code]).toEqual([409, 'handle_taken'])
    const address = await admin('POST', '/agents', { handle: 'atlas-two', email: 'atlas@example.com' })
    expect([address.status, address.data.error.code]).toEqual([409, 'address_taken'])
    expect((await admin('GET', '/agents/atlas-two')).status).toBe(404)
  })

  it('leave nothing half made when two requests race for one handle', async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, (_, i) => admin('POST', '/agents', { handle: 'racer', email: `racer${i}@example.com` })),
    )
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409, 409, 409, 409])
    const boxes = (await server.db.select().from(schema.inboxes)).filter((box) => box.emailAddress.startsWith('racer'))
    expect(boxes).toHaveLength(1)
  })

  it('are listed by label and status, and paged without gaps', async () => {
    for (let i = 0; i < 7; i++) await admin('POST', '/agents', { handle: `paged-${i}`, labels: i % 2 ? ['paged', 'odd'] : ['paged'] })
    // the same creation time for all, as after an upgrade
    await server.db.update(schema.agents).set({ createdAt: '2026-01-01T00:00:00.000Z' })

    const seen: string[] = []
    let cursor = ''
    do {
      const { data } = await admin('GET', `/agents?label=paged&limit=3${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)
      seen.push(...data.data.map((agent: any) => agent.handle))
      cursor = data.next_cursor ?? ''
    } while (cursor)
    expect(seen.sort()).toEqual(['paged-0', 'paged-1', 'paged-2', 'paged-3', 'paged-4', 'paged-5', 'paged-6'])
    expect((await admin('GET', '/agents?labels=paged,odd')).data.data).toHaveLength(3)
    expect((await admin('GET', '/agents?status=paused')).data.data).toHaveLength(0)
  })

  it('send and read mail through their own endpoints', async () => {
    const sent = await admin('POST', '/agents/atlas/messages', { to: 'person@example.com', subject: 'Hello', text: 'Hi' })
    expect(sent.status).toBe(201)
    expect(sent.data.from).toBe('atlas@example.com')
    expect((await admin('GET', '/agents/atlas/messages')).data.data).toHaveLength(1)
    expect((await admin('GET', `/agents/atlas/messages/${sent.data.id}`)).data.subject).toBe('Hello')
    const thread = `/agents/atlas/threads/${sent.data.threadId}`
    expect((await admin('GET', thread)).data.messages).toHaveLength(1)
    expect((await admin('PATCH', thread, { status: 'closed' })).data.status).toBe('closed')
  })

  it('are deleted with their keys, while the mail stays', async () => {
    const { data } = await admin('POST', '/agents', { handle: 'gone', email: 'gone@example.com' })
    const key = await agentKey('gone')
    await admin('POST', '/agents/gone/messages', { to: 'p@example.com', subject: 'Kept', text: 'T' })
    expect((await admin('DELETE', '/agents/gone')).data).toEqual({ id: data.id, deleted: true })
    expect((await as(key.key)('GET', '/agents/me')).status).toBe(401)
    expect((await admin('GET', `/inboxes/${data.email.inboxId}`)).data.status).toBe('archived')
    expect((await admin('GET', `/inboxes/${data.email.inboxId}/messages`)).data.data).toHaveLength(1)
  })
})

describe('an agent key', () => {
  let atlas: ReturnType<typeof as>
  let inboxId: string

  beforeAll(async () => {
    const key = await agentKey('atlas')
    expect(key).toMatchObject({ kind: 'agent' })
    expect(key.key).toMatch(/^pgn_agt_/)
    atlas = as(key.key)
    inboxId = (await admin('GET', '/agents/atlas')).data.email.inboxId
  })

  it('knows what it is', async () => {
    expect((await atlas('GET', '/agents/me')).data.handle).toBe('atlas')
    const self = (await atlas('GET', '/api-keys/self')).data
    expect(self).toMatchObject({ kind: 'agent', organizationId: 'org_default' })
    expect(JSON.stringify(self)).not.toContain('hash')
    expect((await atlas('GET', '/organization')).data.id).toBe('org_default')
    expect((await admin('GET', '/agents/me')).data.error.code).toBe('agent_key_required')
  })

  it('uses its own mailbox through either set of endpoints', async () => {
    const body = { to: 'person@example.com', subject: 'From the agent', text: 'Hi' }
    expect((await atlas('POST', '/agents/atlas/messages', body)).status).toBe(201)
    expect((await atlas('POST', `/inboxes/${inboxId}/messages`, { ...body, text: 'Second' })).status).toBe(201)
    expect((await atlas('POST', '/agents/me/messages', { ...body, text: 'Third' })).data.from).toBe('atlas@example.com')
    expect((await admin('POST', '/agents/me/messages', body)).data.error.code).toBe('agent_key_required')
    expect((await atlas('GET', '/agents/atlas/threads')).status).toBe(200)
    expect((await atlas('GET', '/inboxes')).data.data.map((box: any) => box.id)).toEqual([inboxId])
  })

  it('cannot see another agent, not even that it exists', async () => {
    const other = (await admin('GET', '/agents/quiet')).data
    for (const path of ['/agents/quiet', `/agents/${other.id}`, '/agents/quiet/messages', '/agents/nobody', '/agents/%zz']) {
      expect((await atlas('GET', path)).status, path).toBe(404)
    }
    expect((await atlas('POST', '/agents/quiet/messages', { to: 'a@example.com', subject: 'S', text: 'T' })).status).toBe(404)
    expect((await atlas('GET', `/inboxes/${other.email.inboxId}`)).status).toBe(403)
  })

  it.each([
    ['POST', '/agents', { handle: 'mine' }],
    ['GET', '/agents', undefined],
    ['PATCH', '/agents/atlas', { status: 'active' }],
    ['DELETE', '/agents/atlas', undefined],
    ['PATCH', '/organization', { fromEmail: 'x@example.com' }],
    ['POST', '/api-keys', { name: 'more' }],
    ['GET', '/api-keys', undefined],
    ['GET', '/domains', undefined],
    ['GET', '/webhooks', undefined],
    ['GET', '/contacts', undefined],
    ['GET', '/campaigns', undefined],
    ['GET', '/sequences', undefined],
    ['GET', '/templates', undefined],
    ['GET', '/topics', undefined],
    ['GET', '/stats', undefined],
    ['GET', '/emails', undefined],
    ['POST', '/emails', { to: 'a@example.com', subject: 'S', text: 'T' }],
  ])('is refused on %s %s', async (method, path, body) => {
    const reply = await atlas(method, path, body)
    expect([reply.status, reply.data.error.code]).toEqual([403, 'admin_key_required'])
  })

  it('cannot create, change or delete an inbox', async () => {
    expect((await atlas('POST', '/inboxes', { name: 'n', emailAddress: 'n@example.com' })).status).toBe(403)
    expect((await atlas('PATCH', `/inboxes/${inboxId}`, { name: 'n' })).status).toBe(403)
    expect((await atlas('DELETE', `/inboxes/${inboxId}`)).status).toBe(403)
  })

  it('stops working while the agent is paused, and so does sending as it', async () => {
    await admin('PATCH', '/agents/atlas', { status: 'paused' })
    const own = await atlas('GET', '/agents/me')
    expect([own.status, own.data.error.code]).toEqual([403, 'agent_paused'])
    const sent = ses.sent.length
    const send = await admin('POST', '/agents/atlas/messages', { to: 'a@example.com', subject: 'S', text: 'T' })
    expect([send.status, send.data.error.code]).toEqual([403, 'agent_paused'])
    expect(ses.sent).toHaveLength(sent)
    await admin('PATCH', '/agents/atlas', { status: 'active' })
    expect((await atlas('GET', '/agents/me')).status).toBe(200)
  })

  it('can only be created by a key that may do everything the agent can', async () => {
    const narrow = await admin('POST', '/api-keys', { name: 'narrow', scopes: ['api_keys', 'agents:read'] })
    expect((await as(narrow.data.key)('POST', '/api-keys', { name: 'x', agent: 'atlas' })).status).toBe(403)
    expect((await admin('POST', '/api-keys', { name: 'x', agent: 'atlas', scopes: ['emails'] })).status).toBe(400)
    expect((await admin('POST', '/api-keys', { name: 'x', agent: 'nobody' })).status).toBe(404)
  })
})

describe('inbox endpoints', () => {
  it('create an agent for a new inbox, with a handle from its address', async () => {
    const first = await admin('POST', '/inboxes', { name: 'Support', emailAddress: 'support@example.com' })
    const second = await admin('POST', '/inboxes', { name: 'Support', emailAddress: 'support@example.org' })
    const third = await admin('POST', '/inboxes', { name: 'Odd', emailAddress: '24.7+help@example.com' })
    const handles = await Promise.all(
      [first, second, third].map(async (inbox) => (await admin('GET', `/agents/${inbox.data.agentId}`)).data.handle),
    )
    expect(handles).toEqual(['support', 'support-example-org', 'agent-24-7-help'])
  })

  it('answer as before when an address is taken', async () => {
    const { status, data } = await admin('POST', '/inboxes', { name: 'Support', emailAddress: 'support@example.com' })
    expect([status, data.error.code]).toEqual([409, 'conflict'])
  })
})

describe('new API keys', () => {
  it('are not kept in the database when an Idempotency-Key is sent', async () => {
    const reply = await server.call(server.defaultKey, 'POST', '/api-keys', { name: 'once' }, { 'idempotency-key': 'abc' })
    // The answer to a later request is kept. By then, that of the first would be as well
    await server.call(server.defaultKey, 'POST', '/agents', { handle: 'kept', email: 'kept@example.com' }, { 'idempotency-key': 'later' })
    const stored = JSON.stringify(await until(async () => {
      const rows = await server.db.select().from(schema.idempotencyKeys)
      expect(rows.some((row) => row.key.endsWith(':later'))).toBe(true)
      return rows
    }))
    expect(stored).not.toContain(reply.data.key)
    const [row] = await server.db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, reply.data.id))
    expect(JSON.stringify(row)).not.toContain(reply.data.key)
  })
})
