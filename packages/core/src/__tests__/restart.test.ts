import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'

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
    expect(await news.read()).toMatchObject({ status: 'sent', stats: { total: 12, sent: 11, failed: 1 } })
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

describe('work that was taken, and the server is killed before it says so', () => {
  // What a kill in that moment leaves behind: the work is stored, and the answer to the request is not
  beforeEach(() => server.db.run(sql`create trigger killed before update on idempotency_keys begin select raise(abort, 'killed'); end`))
  afterEach(() => server.db.run(sql`drop trigger if exists killed`))

  const post = (key: string, path: string, body: unknown) =>
    fetch(`${server.url}/v1${path}`, { method: 'POST', headers: { 'x-api-key': server.defaultKey, 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) })
      .then(async (res) => ({ status: res.status, data: (await res.json()) as any }))

  /** The one who took it asks again and is told so, before and after the answer could be stored. Nobody else has it */
  async function takenOnce(path: string, body: unknown, status: number) {
    const mine = `mine-${++count}`
    const first = await post(mine, path, body)
    expect(first.status).toBe(status)
    expect((await server.db.select().from(schema.idempotencyKeys)).filter((row) => row.key.endsWith(mine)).map((row) => row.statusCode)).toEqual([1])
    expect(await post(mine, path, body)).toEqual(first)
    const other = await post(`other-${count}`, path, body)
    expect([other.status, other.data.error.code]).toEqual([409, expect.stringMatching(/_taken$/)])
    await server.db.run(sql`drop trigger killed`)
    expect(await post(mine, path, body)).toEqual(first)
    expect((await server.db.select().from(schema.idempotencyKeys)).filter((row) => row.key.endsWith(mine)).map((row) => row.statusCode)).toEqual([status])
    expect(await post(mine, path, body)).toEqual(first)
    expect((await post(mine, path, { ...(body as object), text: 'something else' })).status).toBe(422)
    // Being refused is not having it
    expect((await post(`other-${count}`, path, body)).status).toBe(409)
  }

  it('a message of a mailbox', async () => {
    await admin('POST', '/agents', { handle: 'taker', email: 'taker@people.example' })
    const [box] = await server.db.select().from(schema.inboxes).where(eq(schema.inboxes.emailAddress, 'taker@people.example'))
    await server.db.insert(schema.inboxMessages).values({ id: 'inm_take', organizationId: 'org_default', inboxId: box.id, direction: 'inbound', from: 'ana@people.example', to: ['taker@people.example'], subject: 'S', text: 'T' })
    await takenOnce('/agents/taker/messages/inm_take/take', {}, 200)
  })

  it('a message from Slack', async () => {
    const { data: bot } = await admin('POST', '/agents', { handle: 'slacker' })
    await server.db.insert(schema.slackMessages).values({ id: 'slm_take', organizationId: 'org_default', agentId: bot.id, direction: 'inbound', channel: 'D1', channelType: 'direct', ts: '1.1', text: 'T', status: 'new' })
    await takenOnce('/agents/slacker/slack/messages/slm_take/take', {}, 200)
  })

  it('a task, and its result is never lost', async () => {
    await admin('POST', '/agents', { handle: 'giver' })
    await admin('POST', '/agents', { handle: 'worker' })
    const { data: task } = await admin('POST', '/agents/giver/tasks', { to: 'worker', text: 'Do it' })
    const path = `/agents/worker/tasks/${task.id}/messages`
    await takenOnce(path, { state: 'working' }, 201)

    // Killed between the state and the result: neither is stored, and the worker can say it again
    await server.db.run(sql`create trigger cut before insert on task_messages begin select raise(abort, 'killed'); end`)
    expect((await post('done-1', path, { state: 'completed', text: 'The result' })).status).toBe(500)
    await server.db.run(sql`drop trigger cut`)
    expect((await admin('GET', `/agents/giver/tasks/${task.id}`)).data.state).toBe('working')
    expect((await post('done-1', path, { state: 'completed', text: 'The result' })).data.state).toBe('completed')
    const { data } = await admin('GET', `/agents/giver/tasks/${task.id}`)
    expect(data.messages.map(({ state, text }: any) => [state, text])).toEqual([['submitted', 'Do it'], ['working', null], ['completed', 'The result']])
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
