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
async function receive(to: string, headers: string[], dmarc = 'PASS') {
  const id = `m-${++count}`
  mail.raw = [...headers, `To: ${to}`, 'Subject: Hi', `Message-ID: <${id}@evil.example>`, '', 'Hello', ''].join('\r\n')
  const pass = { status: 'PASS' }
  const result = await processInboundEmail(server.db, config, {
    notificationType: 'Received',
    mail: { messageId: id, source: 'me@evil.example', destination: [to], commonHeaders: {}, headers: [] } as any,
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
  ])('does not work with %s', async (_what, from) => {
    const bot = await agent()
    await admin('POST', `/agents/${bot.handle}/rules`, { action: 'allow', match: 'trusted.example' })
    const message = await receive(bot.address, [from])
    expect(message.trust).not.toBe('allowed')
    if (message.from === 'boss@trusted.example') expect(message.trust).toBe('unverified')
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
  }, 20_000)

  it('the threading with references does not stop mail from arriving', async () => {
    const bot = await agent()
    const references = Array.from({ length: 5_000 }, (_, i) => `<r${i}@x>`).join('\r\n ')
    expect(await receive(bot.address, ['From: me@evil.example', `References: ${references}`])).toBeTruthy()
  }, 20_000)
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
