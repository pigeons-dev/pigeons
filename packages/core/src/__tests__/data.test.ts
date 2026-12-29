import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { eq, getTableName } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))
const mail = vi.hoisted(() => ({ raw: '' }))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = async () => ({ Body: { transformToByteArray: async () => new TextEncoder().encode(mail.raw) } })
  },
  GetObjectCommand: class {},
}))

import { multiConfig, singleConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import * as schema from '../db/schema.js'
import { createDatabase } from '../db/index.js'
import { processInboundEmail } from '../services/inbound.js'
import { ORGANIZATION_TABLES } from '../services/organization-service.js'
import { EXPORTED_TABLES, NOT_EXPORTED, pruneMessages, pruneRecords, struck } from '../services/retention.js'
import { withoutAddresses } from '../utils/log.js'
import { unseal } from '../middleware/idempotency.js'
import { generateId } from '../utils/id.js'

// What is kept, for how long, and how it is taken out again.

const config = { ...singleConfig, encryptionKey: randomBytes(32).toString('base64') }
type Server = Awaited<ReturnType<typeof startServer>>
let server: Server
let count = 0
const admin = (method: string, path: string, body?: unknown) => server.call(server.defaultKey, method, path, body)
const OLD = '2020-01-01T00:00:00.000Z'

async function agent(base = server, key = server.defaultKey, domain = 'example.com') {
  const handle = `keeper-${++count}`
  const { data } = await base.call(key, 'POST', '/agents', { handle, email: `${handle}@${domain}`, policy: { outbound: 'allow' } })
  const { data: own } = await base.call(key, 'POST', '/api-keys', { name: handle, agent: handle })
  return { handle, id: data.id as string, inboxId: data.email.inboxId as string, address: `${handle}@${domain}`, key: own.key as string }
}

async function receive(to: string, from: string, body = 'Hello', subject?: string, base = server) {
  const id = `d-${++count}`
  mail.raw = `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject ?? `Subject ${id}`}\r\nMessage-ID: <${id}@mail.example>\r\n\r\n${body}\r\n`
  const pass = { status: 'PASS' }
  const result = await processInboundEmail(base.db, config, {
    notificationType: 'Received',
    mail: { messageId: id, source: from, destination: [to], commonHeaders: {} as any, headers: [] },
    receipt: { action: { type: 'S3', bucketName: 'b', objectKey: id }, spamVerdict: pass, virusVerdict: pass, spfVerdict: pass, dkimVerdict: pass, dmarcVerdict: pass, processingTimeMillis: 1 },
  })
  return result!.messageId
}

/** Every row of the organization, as text, to look for something that should be gone. */
async function everything(base: Server, organizationId = 'org_default') {
  const rows: Record<string, unknown[]> = {}
  for (const table of ORGANIZATION_TABLES) rows[getTableName(table)] = await base.db.select().from(table).where(eq(table.organizationId, organizationId))
  return JSON.stringify(rows)
}

beforeAll(async () => {
  server = await startServer(config)
})
afterAll(() => server.close())
beforeEach(() => {
  ses.sent.length = 0
})

describe('records the server only needs for a while', () => {
  it('are deleted after the set time, and nothing that is still needed', async () => {
    const job = (id: string, status: 'completed' | 'dead' | 'pending' | 'running', completedAt: string | null) =>
      server.db.insert(schema.jobs).values({ id, organizationId: 'org_default', type: 'send_email', payload: {}, status, completedAt })
    await job('job_old_done', 'completed', OLD)
    await job('job_old_dead', 'dead', OLD)
    await job('job_new_done', 'completed', new Date().toISOString())
    await job('job_waiting', 'pending', null)
    await server.db.insert(schema.webhookDeliveries).values([
      { id: 'wdl_old', organizationId: 'org_default', webhookId: 'whk_x', eventType: 'email.sent', payload: {}, createdAt: OLD },
      { id: 'wdl_new', organizationId: 'org_default', webhookId: 'whk_x', eventType: 'email.sent', payload: {} },
    ])
    await server.db.insert(schema.sendingCounters).values([
      { organizationId: 'org_default', day: '2020-01-01', period: 0, recipients: 5 },
      { organizationId: 'org_default', day: new Date().toISOString().slice(0, 10), period: 99, recipients: 5 },
    ])
    await server.db.insert(schema.approvalLinks).values({ id: 'apl_old', organizationId: 'org_default', tokenHash: 'h-old', approvalIds: [], sentTo: 'x@example.com', expiresAt: OLD })

    await pruneRecords(server.db, 30)
    expect((await server.db.select({ id: schema.jobs.id }).from(schema.jobs)).map((row) => row.id).sort()).toEqual(['job_new_done', 'job_waiting'])
    expect((await server.db.select({ id: schema.webhookDeliveries.id }).from(schema.webhookDeliveries)).map((row) => row.id)).toEqual(['wdl_new'])
    expect((await server.db.select().from(schema.sendingCounters)).map((row) => row.day)).not.toContain('2020-01-01')
    expect(await server.db.select().from(schema.approvalLinks)).toEqual([])
    await server.db.delete(schema.jobs)
  })
})

describe('messages', () => {
  it('are kept for ever unless the organization sets a time, and then deleted after it', async () => {
    const bot = await agent()
    const [old, recent] = [await receive(bot.address, 'who@other.example', 'An old one'), await receive(bot.address, 'who@other.example', 'A recent one')]
    await server.db.update(schema.inboxMessages).set({ createdAt: OLD }).where(eq(schema.inboxMessages.id, old))
    const { data: sent } = await admin('POST', '/emails', { to: 'a@other.example', subject: 'Old', text: 'T' })
    await server.db.update(schema.emails).set({ createdAt: OLD }).where(eq(schema.emails.id, sent.id))

    await pruneMessages(server.db)
    expect((await admin('GET', `/agents/${bot.handle}/messages/${old}`)).status).toBe(200)

    const scoped = (await admin('POST', '/api-keys', { name: 'some', scopes: ['agents', 'inboxes', 'domains'] })).data.key
    expect((await server.call(scoped, 'PATCH', '/organization', { messageRetentionDays: 1 })).data.error.code).toBe('full_access_required')
    expect((await server.call(bot.key, 'PATCH', '/organization', { messageRetentionDays: 1 })).status).toBe(403)
    expect((await admin('PATCH', '/organization', { messageRetentionDays: 90 })).data.messageRetentionDays).toBe(90)

    await pruneMessages(server.db)
    expect((await admin('GET', `/agents/${bot.handle}/messages/${old}`)).status).toBe(404)
    expect((await admin('GET', `/agents/${bot.handle}/messages/${recent}`)).status).toBe(200)
    expect((await admin('GET', `/emails/${sent.id}`)).status).toBe(404)
    const threads = (await admin('GET', `/agents/${bot.handle}/threads`)).data.data
    expect(threads.map((thread: any) => thread.messageCount)).toEqual([1])
    await admin('PATCH', '/organization', { messageRetentionDays: null })
  })

  it('can be deleted one by one or as a conversation, by an operator only', async () => {
    const bot = await agent()
    const first = await receive(bot.address, 'who@other.example', 'The first', 'One conversation')
    const second = await receive(bot.address, 'who@other.example', 'The second, with a secret word: marzipan', 'One conversation')
    const [{ threadId }] = await server.db.select().from(schema.inboxMessages).where(eq(schema.inboxMessages.id, second))

    expect((await server.call(bot.key, 'DELETE', `/agents/me/messages/${second}`)).status).toBe(403)
    const other = await agent()
    expect((await admin('DELETE', `/agents/${other.handle}/messages/${second}`)).status).toBe(404)
    expect((await admin('DELETE', `/agents/${bot.handle}/messages/${second}`)).data).toEqual({ id: second, deleted: true })
    expect(await everything(server)).not.toContain('marzipan')
    expect((await admin('GET', `/agents/${bot.handle}/messages/${first}`)).status).toBe(200)

    expect((await server.call(bot.key, 'DELETE', `/agents/me/threads/${threadId}`)).status).toBe(403)
    expect((await admin('DELETE', `/agents/${bot.handle}/threads/${threadId}`)).data).toMatchObject({ deleted: true })
    expect((await admin('GET', `/agents/${bot.handle}/messages/${first}`)).status).toBe(404)
    expect((await admin('GET', `/agents/${bot.handle}/threads`)).data.data).toEqual([])
    expect((await admin('GET', '/audit?action=message.deleted')).data.data[0]).toMatchObject({ target: second })
  })
})

describe('a person who asks to be forgotten', () => {
  it('is taken out of everything, and still not written to', async () => {
    const person = 'ana_maria@elsewhere.example'
    const neighbour = 'anaxmaria@elsewhere.example'
    const bot = await agent()
    await admin('POST', '/contacts', { email: person, firstName: 'Ana' })
    await admin('POST', '/contacts', { email: neighbour, firstName: 'Xenia' })
    await receive(bot.address, person, 'Please send me the offer')
    await receive(bot.address, neighbour, 'I am somebody else')
    // Sent by the person's own mail server in the name of a list
    const viaList = await receive(bot.address, 'list@lists.example', 'Posted by a member')
    await server.db.update(schema.inboxMessages).set({ envelopeFrom: person }).where(eq(schema.inboxMessages.id, viaList))
    await server.call(bot.key, 'POST', '/agents/me/messages', { to: person, subject: 'The offer', text: 'Here it is' })
    await server.call(bot.key, 'POST', '/agents/me/messages', { to: [neighbour, person], subject: 'To both', text: 'Hello both' })
    await admin('POST', '/emails', { to: person, subject: 'Receipt', text: 'T' })
    await admin('POST', '/emails', { to: neighbour, subject: 'Receipt', text: 'T' })
    await admin('POST', `/agents/${bot.handle}/rules`, { action: 'allow', match: person })
    await admin('PATCH', `/agents/${bot.handle}`, { policy: { outbound: 'approve_new' } })
    const held = await server.call(bot.key, 'POST', '/agents/me/messages', { to: ['new@elsewhere.example', person], subject: 'Held', text: 'T' })
    expect(held.status).toBe(202)
    expect(await everything(server)).toContain(person)

    const scoped = (await admin('POST', '/api-keys', { name: 'some', scopes: ['contacts', 'inboxes'] })).data.key
    expect((await server.call(scoped, 'POST', '/organization/erase', { address: person })).status).toBe(403)
    expect((await server.call(bot.key, 'POST', '/organization/erase', { address: person })).status).toBe(403)

    const erased = await admin('POST', '/organization/erase', { address: 'Ana_Maria@Elsewhere.example' })
    expect(erased.data).toMatchObject({ erased: true, suppressed: true, contacts: 1, messages: 4, emails: 1, approvals: 1, rules: 1, rawMessagesLeftInStorage: 2 })
    const left = await everything(server)
    expect(left).not.toContain(person)
    expect(left).not.toContain('Please send me the offer')
    // Somebody whose address differs in one letter is not touched
    expect(left).toContain(neighbour)
    expect(left).toContain('I am somebody else')
    expect((await admin('GET', `/contacts/${encodeURIComponent(neighbour)}`)).status).toBe(200)

    // Forgotten, and still not written to
    const again = await admin('POST', '/emails', { to: person, subject: 'News', text: 'T' })
    expect(again.data.error.code).toBe('recipient_suppressed')
    expect((await admin('GET', '/suppressions')).data.data[0].address).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect((await admin('GET', '/audit?action=person.erased')).data.data[0].target).not.toContain('@')
  })

  it('is taken out of what was sent to webhooks, of stored answers, and of conversations that go on', async () => {
    const person = 'passing@elsewhere.example'
    const { data: hook } = await admin('POST', '/webhooks', { url: 'https://hooks.example/x', events: ['email.sent'] })
    const row = (payload: Record<string, unknown>, responseBody: string | null = null) => ({ id: generateId('webhookDelivery'), organizationId: 'org_default', webhookId: hook.id, eventType: 'email.sent', payload, responseBody })
    // More of them than are deleted at once
    await server.db.insert(schema.webhookDeliveries).values([...Array.from({ length: 130 }, () => row({ to: [person] })), row({}, `Thanks for ${person}`), row({ to: [`not-${person}`] }, 'kept')])
    const body = { to: person, subject: 'S', text: 'T' }
    const stored = await server.call(server.defaultKey, 'POST', '/emails', body, { 'Idempotency-Key': 'passing-1' })
    expect(stored.status).toBe(201)
    await server.call(server.defaultKey, 'POST', '/emails', { ...body, to: 'else@elsewhere.example' }, { 'Idempotency-Key': 'passing-2' })

    await admin('POST', '/organization/erase', { address: person })
    const left = await server.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.webhookId, hook.id))
    expect(left.map((delivery) => delivery.responseBody)).toEqual(['kept'])
    // They are encrypted here, so they can only be told apart by reading them the way the server does
    const answers = (await server.db.select().from(schema.idempotencyKeys)).map((row) => JSON.stringify(unseal(row.response, row.key)))
    expect([answers.some((answer) => answer.includes(person)), answers.some((answer) => answer.includes('else@elsewhere.example'))]).toEqual([false, true])
  })

  it('leaves alone an address that only ends or begins the same', () => {
    const address = 'ana@elsewhere.example'
    expect(struck('To Ana@Elsewhere.example, and "ana@elsewhere.example".', address)).toBe('To [erased], and "[erased]".')
    for (const other of [`jo${address}`, `j.${address}`, `${address}.org`, `${address}s`]) {
      expect(struck(`<${other}>`, address)).toBe(`<${other}>`)
    }
  })

  it('can stay reachable when that is what they asked for', async () => {
    await admin('POST', '/contacts', { email: 'later@elsewhere.example' })
    const erased = await admin('POST', '/organization/erase', { address: 'later@elsewhere.example', keepContactable: true })
    expect(erased.data).toMatchObject({ suppressed: false, contacts: 1 })
    expect((await admin('POST', '/emails', { to: 'later@elsewhere.example', subject: 'Hello again', text: 'T' })).status).toBe(201)
  })
})

describe('an export', () => {
  it('holds what belongs to the organization, and no credential', async () => {
    const bot = await agent()
    await receive(bot.address, 'who@other.example', 'Exported words')
    const hook = (await admin('POST', '/webhooks', { url: 'https://hooks.example/h', events: ['email.sent'] })).data
    await server.db.insert(schema.slackApps).values({ id: generateId('slackApp'), organizationId: 'org_default', agentId: bot.id, status: 'connected', mode: 'socket', botToken: 'a-bot-token-in-the-clear' })
    await server.db.insert(schema.outsideAgents).values({ id: generateId('outsideAgent'), organizationId: 'org_default', agentId: bot.id, handle: `partner-${count}`, keyHash: 'the-hash-of-a-partner-key' })

    const reply = await fetch(`${server.url}/v1/organization/export`, { headers: { 'x-api-key': server.defaultKey } })
    expect(reply.status).toBe(200)
    const text = await reply.text()
    const exported = JSON.parse(text)
    expect(exported.organization.id).toBe('org_default')
    expect(exported.notIncluded.join(' ')).toMatch(/API keys.*S3 bucket/)
    expect(exported.messages.some((message: any) => message.text?.includes('Exported words'))).toBe(true)
    expect(exported.agents.some((row: any) => row.handle === bot.handle)).toBe(true)
    expect(exported.webhooks.some((row: any) => row.id === hook.id)).toBe(true)

    const [key] = await server.db.select().from(schema.apiKeys)
    for (const secret of [hook.secret, key.hash, 'a-bot-token-in-the-clear', 'the-hash-of-a-partner-key', 'enc:v1:', 'unsubscribeToken', 'rawMimePath']) {
      expect([secret, text.includes(secret)]).toEqual([secret, false])
    }
    expect((await admin('GET', '/audit?action=organization.exported')).data.data).toHaveLength(1)

    const scoped = (await admin('POST', '/api-keys', { name: 'some', scopes: ['inboxes', 'agents'] })).data.key
    expect((await server.call(scoped, 'GET', '/organization/export')).data.error.code).toBe('full_access_required')
    expect((await server.call(bot.key, 'GET', '/organization/export')).status).toBe(403)
  })

  it('that the caller walks away from does not keep the next one waiting', async () => {
    const bot = await agent()
    const large = 'x'.repeat(40_000)
    for (let i = 0; i < 400; i++) {
      await server.db.insert(schema.inboxMessages).values({ id: generateId('inboxMessage'), organizationId: 'org_default', inboxId: bot.inboxId, direction: 'inbound', from: 'who@other.example', to: [bot.address], text: large })
    }
    // Asks for everything, reads nothing, and hangs up
    const { port, hostname } = new URL(server.url)
    await new Promise<void>((resolve) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`GET /v1/organization/export HTTP/1.1\r\nHost: ${hostname}\r\nx-api-key: ${server.defaultKey}\r\n\r\n`)
        setTimeout(() => {
          socket.destroy()
          resolve()
        }, 300)
      })
    })
    const next = await fetch(`${server.url}/v1/organization/export`, { headers: { 'x-api-key': server.defaultKey }, signal: AbortSignal.timeout(8000) })
    expect(next.status).toBe(200)
    expect(JSON.parse(await next.text()).messages.length).toBeGreaterThanOrEqual(400)
    await server.db.delete(schema.inboxMessages).where(eq(schema.inboxMessages.text, large))
  }, 20_000)

  it('names every table of an organization, or says why it leaves one out', () => {
    expect(new Set([...EXPORTED_TABLES, ...NOT_EXPORTED.keys()])).toEqual(new Set(ORGANIZATION_TABLES))
  })

  it('never holds what belongs to another organization', async () => {
    const shared = await startServer({ ...multiConfig, encryptionKey: config.encryptionKey })
    try {
      const make = async (name: string, domain: string) => {
        const { data } = await shared.call(PLATFORM_KEY, 'POST', '/organizations', { name })
        await shared.call(data.apiKey, 'POST', '/domains', { domain })
        await shared.call(data.apiKey, 'POST', '/contacts', { email: `only-in-${name.toLowerCase()}@${domain}` })
        return data.apiKey as string
      }
      const [alpha, beta] = [await make('Alpha', 'alpha.example'), await make('Beta', 'beta.example')]
      const text = await (await fetch(`${shared.url}/v1/organization/export`, { headers: { 'x-api-key': alpha } })).text()
      expect(text).toContain('only-in-alpha@alpha.example')
      expect(text).not.toContain('beta')
      expect((await shared.call(beta, 'POST', '/organization/erase', { address: 'only-in-alpha@alpha.example' })).data).toMatchObject({ contacts: 0 })
      expect((await shared.call(alpha, 'GET', '/contacts')).data.data).toHaveLength(1)
    } finally {
      shared.close()
    }
  })
})

describe('on the machine', () => {
  it('the database file can only be read by its owner', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pigeons-test-')), 'pigeons.db')
    // From its first moment, and not only after the next start
    const first = createDatabase({ ...singleConfig, databaseUrl: `file:${file}` })
    return first.run('create table t (x)' as never).then(() => {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      // One that an earlier version made open to everyone is closed at the next start
      chmodSync(file, 0o644)
      createDatabase({ ...singleConfig, databaseUrl: `file:${file}` })
      expect(statSync(file).mode & 0o777).toBe(0o600)
    })
  })

  it('the log names the domain an error is about, not the person', () => {
    expect(withoutAddresses('Email address is not verified. The following identities failed the check: Ana.Maria+x@Elsewhere.example, b@c.example')).toBe(
      'Email address is not verified. The following identities failed the check: ***@Elsewhere.example, ***@c.example',
    )
    expect(withoutAddresses('at file:///app/dist/services/x.js:10:5 and https://user@host.example/path')).toBe('at file:///app/dist/services/x.js:10:5 and https://***@host.example/path')
  })
})
