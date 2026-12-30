import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'
import { createWorker, resumeJobs } from '../workers/queue.js'
import { addTemplate } from './helpers/template.js'

// The server stops in the middle of its work: by a crash, or because it is updated. Nobody may get a message twice,
// nobody may be left out without a word, and work goes on where it stopped.

const config = { ...singleConfig, workerPollInterval: 5 }
let server: Awaited<ReturnType<typeof startServer>>
let count = 0
const admin = (method: string, path: string, body?: unknown) => server.call(server.defaultKey, method, path, body)
const jobs = () => server.db.select().from(schema.jobs)
const sentTo = () => ses.sent.map((mail) => mail.Destination.ToAddresses[0])

/** Runs the worker until nothing is left to do. */
async function work() {
  const worker = createWorker(server.db, config)
  worker.start()
  await until(async () => { if ((await jobs()).some((job) => job.status === 'running' || (job.status === 'pending' && job.runAt <= new Date().toISOString()))) throw new Error('busy') })
  await worker.stop()
}
/** What a crash leaves: the send never comes back, and nothing after it is written. */
async function crash(when: () => boolean) {
  const worker = createWorker(server.db, config)
  let cut = () => {}
  const reached = new Promise<void>((resolve) => (cut = resolve))
  ses.beforeSend = () => (when() ? (cut(), new Promise<void>(() => {})) : Promise.resolve())
  worker.start()
  await reached
  void worker.stop()
  ses.beforeSend = undefined
}

beforeAll(async () => {
  server = await startServer(config)
  await addTemplate(server.db)
})
afterAll(() => server.close())
beforeEach(async () => {
  ses.sent.length = 0
  ses.beforeSend = undefined
  await server.db.delete(schema.jobs)
})

async function campaign(people: number) {
  const emails: string[] = []
  const tag = `c${++count}`
  for (let i = 0; i < people; i++) emails.push((await admin('POST', '/contacts', { email: `${tag}-${i}@people.example`, tags: [tag] })).data.email)
  const { data: template } = await admin('POST', '/templates', { slug: tag, name: 'N', subject: 'News', body: '<p>Hi</p>' })
  const { data } = await admin('POST', '/campaigns', { name: tag, templateId: template.id, audienceFilter: { tags: { contains: tag } } })
  await admin('POST', `/campaigns/${data.id}/send`, {})
  return { emails, read: async () => (await admin('GET', `/campaigns/${data.id}`)).data }
}

describe('after a crash', () => {
  it('an email that was on its way is not sent again, and the operator hears of it; the others go out', async () => {
    const ids: string[] = []
    for (let i = 0; i < 4; i++) ids.push((await admin('POST', '/emails', { to: `one-${i}@b.example`, subject: 'S', text: 'T' })).data.id)
    await crash(() => ses.sent.length === 1)
    await admin('POST', '/webhooks', { url: 'https://hooks.example/x', events: ['email.failed'] })
    await resumeJobs(server.db)
    await work()
    const states = Object.fromEntries((await server.db.select().from(schema.emails)).filter((mail) => ids.includes(mail.id)).map((mail) => [mail.to[0], mail.status]))
    const lost = Object.keys(states).filter((to) => states[to] === 'failed')
    expect([lost.length, Object.values(states).filter((state) => state === 'sent').length]).toEqual([1, 3])
    expect(sentTo().filter((to) => lost.includes(to))).toEqual([])
    expect(new Set(sentTo()).size).toBe(3)
    expect((await server.db.select().from(schema.webhookDeliveries)).map((delivery) => delivery.payload)).toEqual([expect.objectContaining({ data: expect.objectContaining({ reason: 'interrupted' }) })])
  })

  it('an email that waits for another try keeps waiting', async () => {
    const { data } = await admin('POST', '/emails', { to: 'try@b.example', subject: 'S', text: 'T' })
    await server.db.update(schema.emails).set({ status: 'sending' }).where(eq(schema.emails.id, data.id))
    await resumeJobs(server.db)
    await work()
    expect(sentTo()).toEqual(['try@b.example'])
  })

  it('a campaign goes on with whoever has not had it, and nobody gets it twice', async () => {
    const news = await campaign(12)
    await crash(() => ses.sent.length === 5)
    expect((await news.read()).status).not.toBe('sent')
    await resumeJobs(server.db)
    await work()
    const got = sentTo()
    expect([got.length, new Set(got).size]).toEqual([11, 11])
    // The one that was on its way in that moment: it may have gone out, so it does not go out again
    expect(news.emails.filter((email) => !got.includes(email))).toHaveLength(1)
    expect(await news.read()).toMatchObject({ status: 'sent', stats: { sent: 11 } })
  })

  it('a person in a sequence is not written to twice, and still gets the next step', async () => {
    const { data: person } = await admin('POST', '/contacts', { email: `seq-${++count}@people.example` })
    const { data: sequence } = await admin('POST', '/sequences', { name: 'S', steps: [{ type: 'email', templateId: 'basic', subject: 'First' }, { type: 'email', templateId: 'basic', subject: 'Second' }] })
    await admin('POST', `/sequences/${sequence.id}/activate`, {})
    await admin('POST', `/sequences/${sequence.id}/enroll`, { contactId: person.id })
    const [first] = await jobs()
    await work()
    // The first step again, as when the server stopped after sending and before writing down that it was done
    await server.db.update(schema.sequenceEnrollments).set({ status: 'active' })
    await server.db.update(schema.jobs).set({ status: 'running' }).where(eq(schema.jobs.id, first.id))
    await resumeJobs(server.db)
    await work()
    expect(ses.sent.map((mail) => mail.Content.Simple.Subject.Data)).toEqual(['First', 'Second'])
  })
})

describe('a message whose sender got no answer', () => {
  const send = (bot: string, key: string, signal?: AbortSignal) =>
    fetch(`${server.url}/v1/agents/${bot}/messages`, {
      method: 'POST', signal, headers: { 'x-api-key': server.defaultKey, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ to: 'ana@people.example', subject: 'S', text: 'T' }),
    }).then(async (res) => ({ status: res.status, data: (await res.json()) as any }))

  it('is not sent a second time, and the sender is told', async () => {
    await admin('POST', '/agents', { handle: 'cut', email: 'cut@people.example' })
    let goOn = () => {}
    ses.beforeSend = () => new Promise((resolve) => (goOn = resolve))
    const caller = new AbortController()
    const first = send('cut', 'k-1', caller.signal).catch(() => 'cut off')
    await until(async () => expect((await server.db.select().from(schema.idempotencyKeys)).map((row) => row.statusCode)).toEqual([0]))
    caller.abort()
    expect(await first).toBe('cut off')
    // Nobody can say now whether it goes out. The same request does not start another one
    await until(async () => expect((await send('cut', 'k-1')).data.error.code).toBe('request_interrupted'))
    goOn()
    await until(async () => expect((await send('cut', 'k-1')).status).toBe(201))
    expect(ses.sent).toHaveLength(1)
  })

  it('may be sent again when it was refused for the moment', async () => {
    await admin('POST', '/agents', { handle: 'busy', email: 'busy@people.example' })
    ses.beforeSend = async () => { throw Object.assign(new Error('Slow down'), { name: 'TooManyRequestsException', $metadata: { httpStatusCode: 429 } }) }
    expect((await send('busy', 'k-2')).status).toBe(429)
    ses.beforeSend = undefined
    await until(async () => expect((await send('busy', 'k-2')).status).toBe(201))
    expect((await send('busy', 'k-2')).status).toBe(201)
    expect(ses.sent).toHaveLength(1)
  })
})

describe('a server that is stopped in good order', () => {
  it('finishes the message it is sending, and the next start goes on with the rest', async () => {
    const news = await campaign(8)
    const worker = createWorker(server.db, config)
    let stopped: Promise<void> | undefined
    ses.beforeSend = async () => {
      if (ses.sent.length === 2) stopped ??= worker.stop()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    worker.start()
    await until(() => expect(stopped).toBeDefined())
    await stopped
    expect(ses.sent).toHaveLength(3)
    expect((await server.db.select().from(schema.emails)).filter((mail) => mail.status === 'sending')).toEqual([])
    ses.beforeSend = undefined
    await resumeJobs(server.db)
    await work()
    expect([...sentTo()].sort()).toEqual([...news.emails].sort())
    expect(await news.read()).toMatchObject({ status: 'sent', stats: { sent: 8, failed: 0 } })
  })

  it('does not pause while there is work: two hundred emails are not held up by the pace of asking', async () => {
    for (let i = 0; i < 2; i++) await admin('POST', '/emails/batch', Array.from({ length: 30 }, (_, at) => ({ to: `many-${i}-${at}@b.example`, subject: 'S', text: 'T' })))
    const worker = createWorker(server.db, { ...config, workerPollInterval: 60_000 })
    worker.start()
    // With a pause of a minute after every ten, this would take six
    await until(() => expect(ses.sent).toHaveLength(60))
    await worker.stop()
  })
})
