import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))

import { multiConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import * as schema from '../db/schema.js'
import { storable } from '../middleware/idempotency.js'

// Requests that are nearly right. Each has to be refused by name: an option that is quietly ignored looks like it worked.

let server: Awaited<ReturnType<typeof startServer>>
const admin = (method: string, path: string, body?: unknown, headers = {}) => server.call(server.defaultKey, method, path, body, headers)

beforeAll(async () => {
  server = await startServer(multiConfig)
  await admin('POST', '/agents', { handle: 'atlas', email: 'atlas@example.com' })
})
afterAll(() => server.close())

describe('a request that is nearly right', () => {
  it.each<[string, string, unknown, number]>([
    ['GET', '/agents?status=sleeping', undefined, 400],
    ['GET', '/suppressions?reason=dislike', undefined, 400],
    ['POST', '/organization/sending/pause', {}, 403],
    ['DELETE', '/api-keys/key_missing', undefined, 404],
    ['GET', '/suppressions/sup_missing', undefined, 404],
    ['DELETE', '/suppressions/sup_missing', undefined, 404],
    ['POST', '/api-keys', { name: 'Environment API key' }, 400],
    ['GET', '/agents/atlas/messages/imsg_missing', undefined, 404],
    ['POST', '/emails', { to: 'a@b.example', subject: 'S', text: 'T', scheduledAt: 'tomorrow' }, 400],
    ['POST', '/emails', { to: 'not an address', subject: 'S', text: 'T' }, 400],
    ['POST', '/campaigns/cmp_missing/resume', {}, 404],
  ])('%s %s is refused', async (method, path, body, status) => {
    const reply = await admin(method, path, body)
    expect([reply.status, typeof reply.data.error?.message]).toEqual([status, 'string'])
  })

  it('with the platform key says what kind of key it is, and what it is not for', async () => {
    expect((await server.call(PLATFORM_KEY, 'GET', '/api-keys/self')).data).toEqual({ kind: 'platform' })
    const { data } = await server.call(PLATFORM_KEY, 'POST', '/organizations', { name: 'One' })
    expect((await server.call(PLATFORM_KEY, 'POST', `/organizations/${data.id}/sending/halt`, {})).status).toBe(404)
    expect((await server.call(PLATFORM_KEY, 'GET', '/organizations/org_missing')).status).toBe(404)
  })

  it('in an agent path that cannot be read is an agent that is not there', async () => {
    const { data: key } = await admin('POST', '/api-keys', { name: 'a', agent: 'atlas' })
    for (const path of ['/agents/%E0%A4%A', '/agents/%']) {
      const reply = await server.call(key.key, 'GET', path)
      expect([path, reply.status >= 400 && reply.status < 500]).toEqual([path, true])
    }
  })

  it('to switch a webhook on again gives it a new start, or the next failure would switch it off', async () => {
    const { data: hook } = await admin('POST', '/webhooks', { url: 'https://hooks.example/y', events: ['email.sent'] })
    const failures = async () => (await server.db.select().from(schema.webhooks).where(eq(schema.webhooks.id, hook.id)))[0].failureCount
    await server.db.update(schema.webhooks).set({ status: 'disabled', failureCount: 10 }).where(eq(schema.webhooks.id, hook.id))
    await admin('PATCH', `/webhooks/${hook.id}`, { events: ['email.failed'] })
    expect(await failures()).toBe(10)
    await admin('PATCH', `/webhooks/${hook.id}`, { status: 'active' })
    expect(await failures()).toBe(0)
  })

  it('for a delivery that is not there, or a webhook that is off, sends nothing again', async () => {
    const { data: hook } = await admin('POST', '/webhooks', { url: 'https://hooks.example/x', events: ['email.sent'] })
    expect((await admin('POST', `/webhooks/${hook.id}/deliveries/whd_missing/replay`, {})).status).toBe(404)
    await admin('PATCH', `/webhooks/${hook.id}`, { status: 'disabled' })
    expect((await admin('POST', `/webhooks/${hook.id}/deliveries/whd_missing/replay`, {})).status).toBe(400)
  })
})

describe('an Idempotency-Key', () => {
  it('may be 255 characters long and no longer', async () => {
    const send = (key: string) => admin('POST', '/topics', { name: `T${key.length}` }, { 'Idempotency-Key': key })
    expect([(await send('k'.repeat(255))).status, (await send('k'.repeat(256))).status]).toEqual([201, 400])
  })

  it('keeps an answer that would be the same again, and none that a second try can better', () => {
    expect([200, 201, 202, 400, 404, 409, 422, 499].every(storable)).toBe(true)
    expect([429, 500, 502, 503].some(storable)).toBe(false)
  })
})

describe('one email with a webhook url of an inbox', () => {
  it('moves the webhook along when the url changes, and takes it away when it is removed', async () => {
    const { data: inbox } = await admin('POST', '/inboxes', { name: 'Support', emailAddress: 'support@example.com', webhookUrl: 'https://hooks.example/one' })
    const urls = async () => (await admin('GET', '/webhooks')).data.data.filter((hook: any) => /\/(one|two)$/.test(hook.url)).map((hook: any) => hook.url)
    expect(await urls()).toEqual(['https://hooks.example/one'])
    await admin('PATCH', `/inboxes/${inbox.id}`, { webhookUrl: 'https://hooks.example/two' })
    expect(await urls()).toEqual(['https://hooks.example/two'])
    await admin('PATCH', `/inboxes/${inbox.id}`, { webhookUrl: null })
    expect(await urls()).toEqual([])
  })
})
