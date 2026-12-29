import { randomBytes } from 'node:crypto'
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn() }))
const mail = vi.hoisted(() => ({ raw: '' }))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = async () => ({ Body: { transformToByteArray: async () => new TextEncoder().encode(mail.raw) } })
  },
  GetObjectCommand: class {},
}))

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import * as schema from '../db/schema.js'
import { logError } from '../utils/log.js'
import { createWorker, resumeOutsideJobs } from '../workers/queue.js'
import { processInboundEmail } from '../services/inbound.js'
import { ensureApiKey } from '../services/api-key-service.js'
import { deliverWebhook, signStandardWebhook } from '../services/webhook-service.js'
import { formatSender } from '../utils/address.js'
import { sendEmail } from '../services/email-sender.js'
import { pruneRecords } from '../services/retention.js'
import { ORGANIZATION_TABLES } from '../services/organization-service.js'
import { generateId } from '../utils/id.js'

// What someone who means harm would try. Each of these worked once, or was close to it.

const config = { ...singleConfig, encryptionKey: randomBytes(32).toString('base64') }
let server: Awaited<ReturnType<typeof startServer>>
let count = 0
const admin = (method: string, path: string, body?: unknown, headers = {}) => server.call(server.defaultKey, method, path, body, headers)

async function agent(options: Record<string, unknown> = {}) {
  const handle = `bot-${++count}`
  await admin('POST', '/agents', { handle, email: `${handle}@example.com`, ...options })
  const { data: key } = await admin('POST', '/api-keys', { name: handle, agent: handle })
  const call = (method: string, path: string, body?: unknown) => server.call(key.key, method, `/agents/me${path}`, body)
  return { handle, address: `${handle}@example.com`, call, send: (to: string, more = {}) => call('POST', '/messages', { to, subject: 'S', text: `T${++count}`, ...more }) }
}

/** An email as SES hands it over. The checks passed, for the domain it really came from. */
async function receive(to: string, headers: string[], dmarc = 'PASS', more: { body?: string; readBySes?: string[] } = {}) {
  const id = `m-${++count}`
  mail.raw = [...headers, `To: ${to}`, 'Subject: Hi', `Message-ID: <${id}@evil.example>`, '', more.body ?? 'Hello', ''].join('\r\n')
  const pass = { status: 'PASS' }
  const result = await processInboundEmail(server.db, config, {
    notificationType: 'Received',
    mail: { messageId: id, source: 'me@evil.example', destination: [to], commonHeaders: more.readBySes ? { from: more.readBySes } : {}, headers: [] } as any,
    receipt: { action: { type: 'S3', bucketName: 'b', objectKey: id }, spamVerdict: pass, virusVerdict: pass, spfVerdict: pass, dkimVerdict: pass, dmarcVerdict: { status: dmarc } } as any,
  } as any)
  const [row] = await server.db.select().from(schema.inboxMessages).where(eq(schema.inboxMessages.id, result!.messageId))
  return row
}

beforeAll(async () => {
  server = await startServer(config)
})
afterAll(() => server.close())
beforeEach(() => {
  ses.sent.length = 0
})

describe('pretending to be someone else', () => {
  it.each([
    ['an address in the name', 'From: "Boss <boss@trusted.example>" <me@evil.example>'],
    ['an address in an encoded name', `From: =?utf-8?B?${Buffer.from('Boss <boss@trusted.example>').toString('base64')}?= <me@evil.example>`],
    ['two senders', 'From: boss@trusted.example, me@evil.example'],
    ['two From lines', 'From: boss@trusted.example\r\nFrom: me@evil.example'],
    ['a group', 'From: Team: boss@trusted.example, me@evil.example;'],
    // Mail programs read these lines differently, so the domain SES checked need not be the one shown here
    ['two addresses in brackets', 'From: <boss@trusted.example> <me@evil.example>'],
    ['a bracket that never closes', 'From: me@evil.example <boss@trusted.example'],
    ['an address before a comment', 'From: me@evil.example(c) <boss@trusted.example>'],
    ['an address in a comment', 'From: (me@evil.example) boss@trusted.example'],
    ['an empty address after a name', 'From: boss@trusted.example <>'],
    ['a route', 'From: <@evil.example:boss@trusted.example>'],
    ['a quoted address before the domain', 'From: "boss@trusted.example"@evil.example'],
    ['a dot after the domain', 'From: <boss@trusted.example.>'],
  ])('does not work with %s', async (_what, from) => {
    const bot = await agent()
    await admin('POST', `/agents/${bot.handle}/rules`, { action: 'allow', match: 'trusted.example' })
    const message = await receive(bot.address, [from])
    expect(message.trust).not.toBe('allowed')
    if (message.from === 'boss@trusted.example') expect(message.trust).toBe('unverified')
  })

  it('does not work when SES read another address in the line', async () => {
    const bot = await agent()
    await admin('POST', `/agents/${bot.handle}/rules`, { action: 'allow', match: 'trusted.example' })
    const message = await receive(bot.address, ['From: Boss <boss@trusted.example>'], 'PASS', { readBySes: ['Boss <me@evil.example>'] })
    expect(message.trust).toBe('unverified')
  })

  it.each([
    ['a name', 'From: The Boss <boss@trusted.example>', ['The Boss <boss@trusted.example>']],
    ['no name', 'From: boss@trusted.example', ['boss@trusted.example']],
    ['its own address as the name', 'From: "boss@trusted.example" <Boss@Trusted.example>', undefined],
    ['an encoded name', `From: =?utf-8?B?${Buffer.from('Böss').toString('base64')}?= <boss@trusted.example>`, undefined],
    ['a quoted name with a comma', 'From: "Boss, The" <boss@trusted.example>', ['"Boss, The" <boss@trusted.example>']],
    ['a name after the address', 'From: boss@trusted.example (The Boss)', undefined],
    ['a folded line', 'From: The Boss\r\n <boss@trusted.example>', undefined],
  ])('still knows an honest sender with %s', async (_what, from, readBySes) => {
    const bot = await agent()
    await admin('POST', `/agents/${bot.handle}/rules`, { action: 'allow', match: 'trusted.example' })
    const message = await receive(bot.address, [from], 'PASS', { readBySes })
    expect(message).toMatchObject({ from: 'boss@trusted.example', trust: 'allowed' })
  })
})

describe('many requests at the same moment', () => {
  // Sending takes time in real life, and everything that is checked before it can be out of date after it
  beforeEach(() => {
    ses.beforeSend = () => new Promise((resolve) => setTimeout(resolve, 20))
  })
  afterEach(() => {
    ses.beforeSend = undefined
  })

  it('do not get past the limits on email', async () => {
    const bot = await agent({ policy: { outbound: 'allow' }, limits: { perRecipientPerHour: 3, newRecipientsPerDay: 2 } })
    const replies = await Promise.all(Array.from({ length: 10 }, () => bot.send('one@other.example')))
    expect(replies.filter((reply) => reply.status === 201)).toHaveLength(3)
    const people = await Promise.all(Array.from({ length: 10 }, (_, i) => bot.send(`p${i}@other.example`)))
    expect(people.filter((reply) => reply.status === 201)).toHaveLength(1)
    const same = await agent({ policy: { outbound: 'allow' } })
    const copies = await Promise.all(Array.from({ length: 5 }, () => same.send('x@other.example', { text: 'Same' })))
    expect(copies.filter((reply) => reply.status === 201)).toHaveLength(1)
  })

  it('do not get past the limits on tasks', async () => {
    const [bot, other] = [await agent({ limits: { tasksPerAgentPerHour: 2, messagesPerTask: 4 } }), await agent()]
    const replies = await Promise.all(Array.from({ length: 8 }, () => bot.call('POST', '/tasks', { to: other.handle, text: 'T' })))
    const made = replies.filter((reply) => reply.status === 201)
    expect(made).toHaveLength(2)
    const said = await Promise.all(Array.from({ length: 8 }, (_, i) => bot.call('POST', `/tasks/${made[0].data.id}/messages`, { text: `M${i}` })))
    expect(said.filter((reply) => reply.status === 201)).toHaveLength(3)
  })
})

describe('flooding', () => {
  it('a person with approvals stops at some point', async () => {
    const bot = await agent()
    let last
    for (let i = 0; i < 120; i++) last = await bot.send(`new${i}@other.example`)
    expect([last!.status, last!.data.error?.code]).toEqual([429, 'too_many_held'])
  }, 90_000)

  it('the threading with references does not stop mail from arriving', async () => {
    const bot = await agent()
    const references = Array.from({ length: 5_000 }, (_, i) => `<r${i}@x>`).join('\r\n ')
    expect(await receive(bot.address, ['From: me@evil.example', `References: ${references}`])).toBeTruthy()
  }, 90_000)
})

describe('slowing down others', () => {
  it('with a server that never answers does not hold up mail', async () => {
    const { fetchWebhook } = await import('../utils/url-validation.js')
    vi.mocked(fetchWebhook).mockImplementation(() => new Promise(() => {}))
    await server.db.delete(schema.jobs)
    await admin('POST', '/webhooks', { url: 'https://tarpit.example/h', events: ['contact.created'] })
    for (let i = 0; i < 40; i++) await admin('POST', '/contacts', { email: `c${i}@other.example` })
    const worker = createWorker(server.db, { ...config, workerPollInterval: 10 })
    worker.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const { data } = await admin('POST', '/emails', { to: 'someone@other.example', subject: 'Important', text: 'T' })
      await vi.waitFor(async () => expect((await admin('GET', `/emails/${data.id}`)).data.status).toBe('sent'), { timeout: 2000 })
    } finally {
      worker.stop()
      vi.mocked(fetchWebhook).mockReset()
    }
  })

  it('with many requests that wait is limited for each key', async () => {
    const bot = await agent()
    const start = performance.now()
    const waits = Array.from({ length: 60 }, () => bot.call('GET', '/tasks?wait=2').then(() => performance.now() - start))
    const times = await Promise.all(waits)
    expect(times.filter((ms) => ms > 1500).length).toBeLessThanOrEqual(20)
    expect(times.filter((ms) => ms > 1500).length).toBeGreaterThan(0)
  })
})

describe('a restart', () => {
  it('takes up calls that were cut off, and never sends an email twice', async () => {
    await server.db.delete(schema.jobs)
    const job = (type: string) => ({ id: `job_${type}`, organizationId: 'org_default', type, payload: {}, status: 'running' as const })
    await server.db.insert(schema.jobs).values([job('slack.receive'), job('webhook.deliver'), job('send_email')])
    await resumeOutsideJobs(server.db)
    const states = Object.fromEntries((await server.db.select().from(schema.jobs)).map(({ type, status }) => [type, status]))
    expect(states).toEqual({ 'slack.receive': 'pending', 'webhook.deliver': 'pending', send_email: 'running' })
    await server.db.delete(schema.jobs)
  })
})

describe('the log', () => {
  it('does not hold what people wrote', () => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      logError('Broken', Object.assign(new Error('Failed query: insert params: my secret'), { query: 'insert into x', params: ['my secret'], cause: new Error('disk full') }))
      expect(print.mock.calls.flat().join(' ')).toBe('Broken: disk full in insert into x')
    } finally {
      print.mockRestore()
    }
  })
})

describe('an agent key', () => {
  it('learns only the name of its organization', async () => {
    await admin('PATCH', '/organization', { approverEmail: 'boss@example.com' })
    const { data: key } = await admin('POST', '/api-keys', { name: 'k', agent: (await agent()).handle })
    expect((await server.call(key.key, 'GET', '/organization')).data).toEqual({ id: 'org_default', name: 'Default' })
    await admin('PATCH', '/organization', { approverEmail: null })
  })
})

describe('reading the database', () => {
  it('does not give away a secret from a stored response', async () => {
    const headers = { 'idempotency-key': 'k-1' }
    const first = await admin('POST', '/webhooks', { url: 'https://hooks.example/h', events: ['email.sent'] }, headers)
    expect(first.data.secret).toMatch(/^whsec_/)
    await vi.waitFor(async () => expect(await server.db.select().from(schema.idempotencyKeys)).toHaveLength(1))
    expect(JSON.stringify(await server.db.select().from(schema.idempotencyKeys))).not.toContain(first.data.secret)
    // and the same request still gets the same answer
    expect((await admin('POST', '/webhooks', { url: 'https://hooks.example/h', events: ['email.sent'] }, headers)).data).toEqual(first.data)
  })
})

describe('an email made to be expensive', () => {
  const html = (body: string) => ['From: me@evil.example', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8']

  it('does not hold up the server with a huge table', async () => {
    const bot = await agent()
    // Turning this into text took 5 seconds, and 50 seconds at 10 MB
    const table = `<table>${`<tr>${'<td>a</td>'.repeat(550)}</tr>`.repeat(550)}</table>`
    const started = Date.now()
    const message = await receive(bot.address, html(table), 'PASS', { body: table })
    expect(Date.now() - started).toBeLessThan(8000)
    expect(message.html!.length).toBeLessThanOrEqual(1024 * 1024)
    expect(message.text).toMatch(/^a a a/)
    expect(message.warnings).toContain('truncated')
  })

  it('keeps only the start of a very long text', async () => {
    const bot = await agent()
    const message = await receive(bot.address, ['From: me@evil.example'], 'PASS', { body: 'word '.repeat(600_000) })
    expect(message.text!.length).toBeLessThanOrEqual(1024 * 1024)
    expect(message.warnings).toContain('truncated')
    expect(JSON.stringify(message).length).toBeLessThan(3 * 1024 * 1024)
  })

  it('keeps long headers, names and ids out of the database', async () => {
    const bot = await agent()
    const long = 'x'.repeat(5000)
    const message = await receive(bot.address, [
      'From: me@evil.example', `X-Long: ${long}`, `In-Reply-To: <${long}@evil.example>`, `References: <${long}@evil.example> <ok@evil.example>`,
      `Thread-Index: ${long}`,
    ])
    expect(message.headers!['x-long'].length).toBeLessThanOrEqual(2000)
    expect(message.inReplyTo).toBeNull()
    expect(message.references).toEqual(['<ok@evil.example>'])
  })

  it('is dropped without an error when it cannot be read', async () => {
    const parts = '--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n'.repeat(5000)
    mail.raw = `From: me@evil.example\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n`
    const pass = { status: 'PASS' }
    const result = await processInboundEmail(server.db, config, {
      notificationType: 'Received',
      mail: { messageId: 'unreadable', source: 'me@evil.example', destination: ['nobody@example.com'], commonHeaders: {}, headers: [] } as any,
      receipt: { action: { type: 'S3', bucketName: 'b', objectKey: 'unreadable' }, spamVerdict: pass, virusVerdict: pass, spfVerdict: pass, dkimVerdict: pass, dmarcVerdict: pass } as any,
    } as any)
    expect(result).toBeNull()
  })
})

describe('asking for more than a page', () => {
  it('gets at most 100 rows, whatever the limit says', async () => {
    await admin('POST', '/contacts/batch', Array.from({ length: 130 }, (_, i) => ({ email: `page${i}@list.example` })))
    for (const limit of ['-2', '-1000', '0', 'abc', '1e9', '100000', '2.5']) {
      const reply = await admin('GET', `/contacts?limit=${limit}`)
      expect([limit, reply.status]).toEqual([limit, 200])
      expect(reply.data.data.length).toBeLessThanOrEqual(100)
    }
    for (const path of ['/inboxes', '/agents', '/webhooks', '/audit', '/approvals', '/templates', '/emails', '/campaigns', '/sequences', '/topics']) {
      for (const limit of ['-2', 'abc']) {
        const reply = await admin('GET', `${path}?limit=${limit}`)
        expect([path, limit, reply.status]).toEqual([path, limit, 200])
        expect(reply.data.data.length).toBeLessThanOrEqual(100)
      }
    }
    const { data } = await admin('GET', '/audit?limit=-2')
    expect(data.data.length).toBeLessThanOrEqual(25)
  })

  it('with a value given twice is a mistake of the caller, not of the server', async () => {
    expect((await admin('GET', '/emails?cursor=a&cursor=b')).status).toBe(400)
    expect((await admin('GET', '/agents?status=active&status=paused')).status).toBe(400)
  })
})

describe('a server of someone else that answers without end', () => {
  it('is not read to the end', async () => {
    const { fetchWebhook } = await import('../utils/url-validation.js')
    let sent = 0
    const endless = new ReadableStream({
      pull(controller) {
        sent += 64 * 1024
        controller.enqueue(new Uint8Array(64 * 1024).fill(97))
      },
    })
    vi.mocked(fetchWebhook).mockResolvedValueOnce(new Response(endless) as never)
    await server.db.delete(schema.webhooks)
    await admin('POST', '/webhooks', { url: 'https://flood.example/h', events: ['contact.created'] })
    await server.db.delete(schema.webhookDeliveries)
    await admin('POST', '/contacts', { email: 'flood@other.example' })
    const [delivery] = await server.db.select().from(schema.webhookDeliveries)
    await Promise.race([
      deliverWebhook(server.db, delivery.id),
      new Promise((_, reject) => setTimeout(() => reject(new Error('still reading after 2 seconds')), 2000)),
    ])
    expect(sent).toBeLessThan(1024 * 1024)
    const [stored] = await server.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.id, delivery.id))
    expect(stored.responseBody!.length).toBeLessThanOrEqual(1000)
    await server.db.delete(schema.webhooks)
    await server.db.delete(schema.jobs)
  })
})

describe('a line break in a subject', () => {
  it('is refused, so nothing can be added to the email that asks for approval', async () => {
    const bot = await agent()
    const fake = 'Quarterly numbers\nRead and decide: https://evil.example/approve'
    expect((await bot.send('new@other.example', { subject: fake })).status).toBe(400)
    expect((await admin('POST', '/emails', { to: 'new@other.example', subject: fake, text: 'T' })).status).toBe(400)
  })

  it('and too many recipients are refused', async () => {
    const bot = await agent()
    const many = Array.from({ length: 60 }, (_, i) => `r${i}@other.example`)
    expect((await bot.call('POST', '/messages', { to: many, subject: 'S', text: 'T' })).status).toBe(400)
  })
})

describe('keys', () => {
  it('from the environment stop working when another one takes their place', async () => {
    const [first, second] = [`pgn_${'a'.repeat(40)}`, `pgn_${'b'.repeat(40)}`]
    await ensureApiKey(server.db, first)
    expect((await server.call(first, 'GET', '/api-keys/self')).status).toBe(200)
    await ensureApiKey(server.db, second)
    expect((await server.call(second, 'GET', '/api-keys/self')).status).toBe(200)
    expect((await server.call(first, 'GET', '/api-keys/self')).status).toBe(401)
    // Keys that people made are left alone
    expect((await admin('GET', '/api-keys/self')).status).toBe(200)
  })

  it('that expire cannot make a key that lasts longer', async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString()
    const { data: short } = await admin('POST', '/api-keys', { name: 'short', scopes: ['api_keys', 'emails'], expiresAt: soon })
    const made = await server.call(short.key, 'POST', '/api-keys', { name: 'child', scopes: ['emails'] })
    const later = await server.call(short.key, 'POST', '/api-keys', { name: 'child', scopes: ['emails'], expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect([made.status, later.status]).toEqual([201, 201])
    for (const child of [made, later]) expect((await server.call(child.data.key, 'GET', '/api-keys/self')).data.expiresAt).toBe(soon)
  })
})

describe('a key that only reads', () => {
  it('changes nothing, whichever endpoint it tries', async () => {
    const bot = await agent({ policy: { outbound: 'allow' } })
    const { data: reader } = await admin('POST', '/api-keys', { name: 'watch', agent: bot.handle, readOnly: true })
    expect(reader.readOnly).toBe(true)
    const as = (method: string, path: string, body?: unknown) => server.call(reader.key, method, path, body)
    expect((await as('GET', '/api-keys/self')).data).toMatchObject({ kind: 'agent', readOnly: true })
    for (const path of ['/agents/me', '/agents/me/messages', '/agents/me/threads', '/agents/me/tasks', '/agents/me/directory', '/approvals']) {
      expect([path, (await as('GET', path)).status]).toEqual([path, 200])
    }
    for (const [method, path, body] of [
      ['POST', '/agents/me/messages', { to: 'x@other.example', subject: 'S', text: 'T' }],
      ['POST', '/agents/me/tasks', { to: 'someone', text: 'T' }],
      ['PATCH', '/agents/me/threads/thr_1', { status: 'closed' }],
      ['POST', '/agents/me/slack/messages', { to: '#team', text: 'T' }],
      ['POST', '/approvals/apr_1/cancel', {}],
      ['DELETE', '/agents/me'],
    ] as const) {
      const reply = await as(method, path, body)
      expect([path, reply.status, reply.data.error.code]).toEqual([path, 403, 'read_only_key'])
    }
    expect(ses.sent).toHaveLength(0)

    const { data: auditor } = await admin('POST', '/api-keys', { name: 'audit', readOnly: true })
    expect((await server.call(auditor.key, 'GET', '/agents')).status).toBe(200)
    expect((await server.call(auditor.key, 'POST', '/api-keys', { name: 'more' })).data.error.code).toBe('read_only_key')
    expect((await server.call(auditor.key, 'DELETE', `/agents/${bot.handle}`)).status).toBe(403)
  })
})

describe('trying keys', () => {
  it('is slowed down after 30 wrong ones, without locking out a key that is in use', async () => {
    const guarded = await startServer(config)
    const now = vi.spyOn(Date, 'now')
    try {
      const start = Date.now()
      now.mockReturnValue(start)
      const call = (key: string) => guarded.call(key, 'GET', '/api-keys/self')
      const { data: fresh } = await guarded.call(guarded.defaultKey, 'POST', '/api-keys', { name: 'fresh' })
      expect((await call(guarded.defaultKey)).status).toBe(200)

      const wrong = await Promise.all(Array.from({ length: 30 }, (_, i) => call(`pgn_${'w'.repeat(40)}${i}`)))
      expect(wrong.every((reply) => reply.status === 401)).toBe(true)
      const next = await call(`pgn_${'w'.repeat(40)}x`)
      expect([next.status, next.data.error.code]).toEqual([429, 'too_many_failed_attempts'])
      expect((await fetch(`${guarded.url}/v1/emails`)).status).toBe(429)
      // The key that was in use goes on working. One that was not waits like the guesser
      expect((await call(guarded.defaultKey)).status).toBe(200)
      expect((await call(fresh.key)).status).toBe(429)

      now.mockReturnValue(start + 61_000)
      expect((await call(fresh.key)).status).toBe(200)
      expect((await call(`pgn_${'w'.repeat(40)}y`)).status).toBe(401)
    } finally {
      now.mockRestore()
      guarded.close()
    }
  })
})

describe('the same request sent again', () => {
  it('at the same moment is carried out once', async () => {
    // The first one is not done before the others were answered, however fast or slow this machine is
    const { validateWebhookUrl } = await import('../utils/url-validation.js')
    let finish = () => {}
    vi.mocked(validateWebhookUrl).mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    const headers = { 'idempotency-key': 'twice-1' }
    const create = () => admin('POST', '/webhooks', { url: 'https://once.example/h', events: ['email.sent'] }, headers)
    try {
      let answered = 0
      const replies = await Promise.all([1, 2, 3, 4].map(async () => {
        const reply = await create()
        if (++answered === 3) finish()
        return reply
      }))
      const made = (await server.db.select().from(schema.webhooks)).filter(({ url }) => url === 'https://once.example/h')
      expect(made).toHaveLength(1)
      expect(replies.filter((reply) => reply.status === 201)).toHaveLength(1)
      expect(replies.filter((reply) => reply.data.error?.code === 'request_in_progress')).toHaveLength(3)
      // Afterwards it gets the answer of the first one
      expect((await create()).data.id).toBe(made[0].id)
    } finally {
      vi.mocked(validateWebhookUrl).mockReset()
    }
  })

  it('after a refusal for a limit is tried again, not refused for a day', async () => {
    const bot = await agent({ policy: { outbound: 'allow' }, limits: { perRecipientPerHour: 1 } })
    const { data: key } = await admin('POST', '/api-keys', { name: 'again', agent: bot.handle })
    const send = (text: string, headers = {}) => server.call(key.key, 'POST', '/agents/me/messages', { to: 'p@other.example', subject: 'S', text }, headers)
    expect((await send('First')).status).toBe(201)
    const headers = { 'idempotency-key': 'limit-1' }
    expect((await send('Second', headers)).status).toBe(429)
    await admin('PATCH', `/agents/${bot.handle}`, { limits: { perRecipientPerHour: 5 } })
    expect((await send('Second', headers)).status).toBe(201)
    // and from then on the answer stays the same
    expect((await send('Second', headers)).status).toBe(201)
    expect(ses.sent).toHaveLength(2)
  })
})

describe('one organization with a lot to send', () => {
  it('does not keep the mail of another one waiting', async () => {
    await server.db.delete(schema.jobs)
    await server.db.insert(schema.organizations).values({ id: 'org_busy', name: 'Busy' }).onConflictDoNothing()
    const queue = async (organizationId: string, runAt: string) => {
      const id = generateId('email')
      await server.db.insert(schema.emails).values({ organizationId, id, from: 'hello@operator.example', to: ['x@other.example'], subject: 'S', text: 'T', status: 'queued' })
      await server.db.insert(schema.jobs).values({ organizationId, id: generateId('job'), type: 'send_email', payload: { emailId: id }, runAt })
      return id
    }
    const busy = []
    for (let i = 0; i < 60; i++) busy.push(await queue('org_busy', `2020-01-01T00:00:${String(i).padStart(2, '0')}.000Z`))
    const mine = await queue('org_default', new Date().toISOString())
    ses.beforeSend = () => new Promise((resolve) => setTimeout(resolve, 5))
    const worker = createWorker(server.db, { ...config, workerPollInterval: 10 })
    worker.start()
    try {
      const status = async (id: string) => (await server.db.select().from(schema.emails).where(eq(schema.emails.id, id)))[0].status
      await vi.waitFor(async () => expect(await status(mine)).toBe('sent'), { timeout: 30_000, interval: 10 })
      const sent = (await Promise.all(busy.map(status))).filter((state) => state === 'sent').length
      expect(sent).toBeLessThan(40)
    } finally {
      worker.stop()
      ses.beforeSend = undefined
      await new Promise((resolve) => setTimeout(resolve, 100))
      await server.db.delete(schema.jobs)
    }
  })

  it('or a long campaign, does not keep single emails waiting', async () => {
    await server.db.delete(schema.jobs)
    await admin('POST', '/contacts/batch', Array.from({ length: 40 }, (_, i) => ({ email: `campaign${i}@list.example`, tags: ['long'] })))
    const { data: campaign } = await admin('POST', '/campaigns', { name: 'Long', subject: 'News', audienceFilter: { tags: { contains: 'long' } } })
    expect((await admin('POST', `/campaigns/${campaign.id}/send`)).status).toBe(200)
    ses.beforeSend = () => new Promise((resolve) => setTimeout(resolve, 25))
    const worker = createWorker(server.db, { ...config, workerPollInterval: 10 })
    worker.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      const { data: email } = await admin('POST', '/emails', { to: 'urgent@other.example', subject: 'Reset your password', text: 'T' })
      await vi.waitFor(async () => expect((await admin('GET', `/emails/${email.id}`)).data.status).toBe('sent'), { timeout: 30_000, interval: 10 })
      expect((await admin('GET', `/campaigns/${campaign.id}`)).data.status).not.toBe('sent')
      await vi.waitFor(async () => expect((await admin('GET', `/campaigns/${campaign.id}`)).data.status).toBe('sent'), { timeout: 30_000 })
    } finally {
      worker.stop()
      ses.beforeSend = undefined
      await server.db.delete(schema.jobs)
    }
  }, 90_000)
})

describe('the name of a sender', () => {
  it('cannot add a second address to From', () => {
    expect(formatSender('News', 'news@example.com')).toBe('"News" <news@example.com>')
    expect(formatSender('Acme, Inc.', 'news@example.com')).toBe('"Acme, Inc." <news@example.com>')
    expect(formatSender('Boss <boss@other.example>, x', 'news@example.com')).toBe('"Boss boss at other.example, x" <news@example.com>')
    expect(formatSender('a"\\b\r\nBcc: x@y.example', 'news@example.com')).toBe('"ab Bcc: x at y.example" <news@example.com>')
    expect(formatSender('Zoë', 'news@example.com')).toBe(`=?UTF-8?B?${Buffer.from('Zoë').toString('base64')}?= <news@example.com>`)
    expect(formatSender('', 'news@example.com')).toBe('news@example.com')
  })

  // SES sends such a name as it is, and many mail programs show the name alone
  it('cannot read as the address of somebody else', () => {
    expect(formatSender('boss@other.example', 'news@example.com')).toBe('"boss at other.example" <news@example.com>')
    expect(formatSender('Help (boss\uff20other.example)', 'news@example.com')).toBe('"Help (boss at other.example)" <news@example.com>')
    expect(formatSender('News@Example.com', 'news@example.com')).toBe('"News@Example.com" <news@example.com>')
    expect(formatSender('Sales @ Acme', 'news@example.com')).toBe('"Sales @ Acme" <news@example.com>')
  })
})

describe('a header an API call adds to an email', () => {
  it('cannot name another sender', async () => {
    ses.sent.length = 0
    await sendEmail(config, {
      from: 'news@example.com',
      to: ['a@other.example'],
      subject: 'S',
      text: 'T',
      headers: { 'X-Campaign': 'spring', Sender: 'boss@other.example', 'resent-from': 'boss@other.example', 'Resent-Sender ': 'boss@other.example', FROM: 'boss@other.example', 'Return-Path': 'boss@other.example' },
    })
    expect(ses.sent[0].Content.Simple.Headers).toEqual([{ Name: 'X-Campaign', Value: 'spring' }])
  })
})

describe('what the server answers', () => {
  it('always tells browsers not to guess the type, also to Slack and to other agents', async () => {
    for (const [method, path] of [['GET', '/health'], ['POST', '/v1/slack/events/none'], ['POST', '/a2a/none'], ['GET', '/v1/a/none'], ['GET', '/v1/emails']]) {
      const reply = await fetch(`${server.url}${path}`, { method })
      expect([path, reply.headers.get('x-content-type-options')]).toEqual([path, 'nosniff'])
    }
  })

  it('counts callers by their own address behind a proxy, when told that there is one', async () => {
    const proxied = await startServer({ ...config, trustProxy: 1 })
    const direct = await startServer(config)
    try {
      const page = (base: string, address: string) => fetch(`${base}/v1/a/none`, { headers: { 'x-forwarded-for': address } }).then((reply) => reply.status)
      for (let i = 0; i < 60; i++) await page(proxied.url, '203.0.113.1')
      expect(await page(proxied.url, '203.0.113.1')).toBe(429)
      // Someone else still reaches the page, which would not be so if all counted as the proxy
      expect(await page(proxied.url, '203.0.113.2')).toBe(404)
      // Without a proxy the header is something anyone can write, so it changes nothing
      for (let i = 0; i < 60; i++) await page(direct.url, `203.0.113.${i}`)
      expect(await page(direct.url, '203.0.113.200')).toBe(429)
    } finally {
      proxied.close()
      direct.close()
    }
  })
})

describe('the doors that take no key', () => {
  it('answer nonsense with a refusal, change nothing, and call nobody', async () => {
    // Behind a proxy, so that each request can come from an address of its own and none is stopped by a limit
    const open = await startServer({ ...config, baseUrl: 'https://pigeons.example.com', trustProxy: 1 })
    let caller = 0
    const called = vi.spyOn(globalThis, 'fetch')
    try {
      const { data: made } = await open.call(open.defaultKey, 'POST', '/agents', { handle: 'door', email: 'door@example.com' })
      const rows = async () => JSON.stringify(await Promise.all(ORGANIZATION_TABLES.map((table) => open.db.select().from(table))))
      const before = await rows()

      const ids = ['none', made.id, '%00', '..%2f..%2fv1%2fapi-keys', 'x'.repeat(2000), '%F0%9F%90%A6', "'%20OR%201=1--"]
      const unsigned = { Type: 'Notification', TopicArn: 'arn:aws:sns:us-east-1:123456789012:someone-elses', MessageId: 'm', Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'x' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'door@example.com' }] } }) }
      const subscribe = { Type: 'SubscriptionConfirmation', TopicArn: unsigned.TopicArn, SubscribeURL: 'https://collect.example/confirm', Token: 't' }
      const bodies: Array<[string, string]> = [
        ['application/json', ''], ['application/json', '{'], ['application/json', '[]'], ['application/json', 'null'], ['application/json', '"text"'],
        ['application/json', JSON.stringify(unsigned)], ['text/plain', JSON.stringify(unsigned)], ['text/plain', JSON.stringify(subscribe)], ['application/json', JSON.stringify(subscribe)],
        ['application/json', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } })],
        ['application/json', JSON.stringify({ type: 'url_verification', challenge: 'c' })],
        ['application/x-www-form-urlencoded', 'id=apr_1&decision=approve&kind=message'], ['application/x-www-form-urlencoded', 'payload=%7B%22type%22%3A%22block_actions%22%7D'],
        ['application/octet-stream', '\u0000\u0001\u0002'], ['text/xml', '<a/>'], ['application/json', '{"a":'.repeat(2000) + '1' + '}'.repeat(2000)],
      ]
      const doors: Array<[string, (id: string) => string]> = [
        ['GET', () => '/health'], ['POST', () => '/mcp'], ['GET', () => '/mcp'], ['GET', (id) => `/v1/t/${id}`], ['GET', (id) => `/v1/u/${id}`], ['POST', (id) => `/v1/u/${id}`], ['GET', (id) => `/v1/a/${id}`], ['POST', (id) => `/v1/a/${id}`],
        ['POST', () => '/v1/internal/ses/events'], ['POST', () => '/v1/internal/ses/inbound'], ['POST', (id) => `/v1/slack/events/${id}`], ['GET', () => '/v1/slack/oauth?code=x&state=y'],
        ['GET', (id) => `/a2a/${id}/.well-known/agent-card.json`], ['POST', (id) => `/a2a/${id}`], ['GET', (id) => `/a2a/${id}/tasks/x`], ['POST', (id) => `/a2a/${id}/message:send`], ['DELETE', (id) => `/a2a/${id}`],
      ]
      const failures: string[] = []
      for (const [method, door] of doors) {
        for (const id of door('a') === door('b') ? ['none'] : ids) {
          for (const [type, body] of method === 'POST' ? bodies : [['', '']]) {
            const from = { 'x-forwarded-for': `198.51.${Math.floor(++caller / 250)}.${caller % 250}` }
            const reply = await fetch(`${open.url}${door(id)}`, { method, headers: type ? { 'content-type': type, ...from } : from, body: method === 'POST' ? body : undefined })
            if (reply.status >= 500 || reply.status === 429) failures.push(`${method} ${door(id).slice(0, 60)} ${type} ${body.slice(0, 40)} -> ${reply.status}`)
            await reply.arrayBuffer()
          }
        }
      }
      expect(failures).toEqual([])
      expect(await rows()).toBe(before)
      // Nothing was fetched on the say-so of a stranger: not the address to confirm, and no certificate of a topic that is not ours
      const outside = called.mock.calls.map(([url]) => String(url)).filter((url) => !url.startsWith(open.url))
      expect(outside).toEqual([])
    } finally {
      called.mockRestore()
      open.close()
    }
  }, 60_000)
})

describe('a webhook secret that got out', () => {
  it('can be replaced without a gap, and neither secret is shown or stored in the clear again', async () => {
    const { fetchWebhook } = await import('../utils/url-validation.js')
    const sent: Array<Record<string, string>> = []
    vi.mocked(fetchWebhook).mockImplementation(async (_url, init) => {
      sent.push(init!.headers as Record<string, string>)
      return new Response('ok') as never
    })
    try {
      await server.db.delete(schema.webhooks)
      const made = (await admin('POST', '/webhooks', { url: 'https://rotate.example/h', events: ['contact.created'] })).data
      const rotated = await admin('POST', `/webhooks/${made.id}/rotate-secret`)
      expect(rotated.status).toBe(200)
      expect(rotated.data.secret).toMatch(/^whsec_/)
      expect(rotated.data.secret).not.toBe(made.secret)
      expect(new Date(rotated.data.previousSecretExpiresAt).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000)

      for (const shown of [await admin('GET', `/webhooks/${made.id}`), await admin('GET', '/webhooks'), await admin('PATCH', `/webhooks/${made.id}`, { status: 'active' })]) {
        expect(JSON.stringify(shown.data)).not.toMatch(/whsec_|enc:v1|previousSecret"/)
      }
      const stored = JSON.stringify(await server.db.select().from(schema.webhooks))
      expect(stored).not.toContain(made.secret)
      expect(stored).not.toContain(rotated.data.secret)

      const deliver = async () => {
        await server.db.delete(schema.webhookDeliveries)
        await admin('POST', '/contacts', { email: `rotate${++count}@other.example` })
        const [delivery] = await server.db.select().from(schema.webhookDeliveries)
        await deliverWebhook(server.db, delivery.id)
        const headers = sent.at(-1)!
        const body = JSON.stringify(delivery.payload)
        const signed = (secret: string) => signStandardWebhook(delivery.id, Number(headers['webhook-timestamp']), body, secret)
        return { signatures: headers['webhook-signature'].split(' '), signed }
      }
      // While the two overlap, a receiver that knows either of them accepts the delivery
      const during = await deliver()
      expect(during.signatures).toEqual([during.signed(rotated.data.secret), during.signed(made.secret)])
      // A day later only the new one signs
      await server.db.update(schema.webhooks).set({ previousSecretExpiresAt: new Date(Date.now() - 1000).toISOString() })
      const after = await deliver()
      expect(after.signatures).toEqual([after.signed(rotated.data.secret)])
      expect((await admin('GET', `/webhooks/${made.id}`)).data.previousSecretExpiresAt).toBeNull()
      // and the old one is not kept any longer
      await pruneRecords(server.db, 30)
      expect((await server.db.select().from(schema.webhooks))[0]).toMatchObject({ previousSecret: null, previousSecretExpiresAt: null })

      // A webhook copies what happens to somewhere else, so the log says who set it up, where to, and who changed it
      await admin('PATCH', `/webhooks/${made.id}`, { url: 'https://user:hunter2hunter2@elsewhere.example/h' })
      await admin('DELETE', `/webhooks/${made.id}`)
      const log = (await admin('GET', '/audit?limit=100')).data.data.filter((entry: { target: string }) => entry.target === made.id)
      expect(log.map((entry: { action: string }) => entry.action).sort()).toEqual(['webhook.created', 'webhook.deleted', 'webhook.secret_replaced', 'webhook.updated', 'webhook.updated'])
      expect(log.find((entry: { action: string }) => entry.action === 'webhook.created').detail).toMatchObject({ host: 'rotate.example' })
      expect(JSON.stringify(log)).not.toMatch(/hunter2|whsec_/)
    } finally {
      vi.mocked(fetchWebhook).mockReset()
      await server.db.delete(schema.webhooks)
      await server.db.delete(schema.jobs)
    }
  })
})
