import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))
vi.mock('../services/sns.js', () => ({
  SnsRejectedError: class extends Error {},
  createSnsVerifier: () => ({ verify: async (body: unknown) => body, confirmSubscription: async () => {} }),
}))

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { addTemplate } from './helpers/template.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'
import { createWorker } from '../workers/queue.js'

// The numbers of campaigns and sequences. They are changed from several sides at once, and each of them has to be right.

const config = { ...singleConfig, workerPollInterval: 5, openTracking: true }
let server: Awaited<ReturnType<typeof startServer>>
let worker: ReturnType<typeof createWorker>
const admin = async (method: string, path: string, body?: unknown) => (await server.call(server.defaultKey, method, path, body)).data

const report = (eventType: 'Delivery' | 'Bounce' | 'Complaint', mail: { sesMessageId: string | null }) =>
  fetch(`${server.url}/v1/internal/ses/events`, {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ Type: 'Notification', Message: JSON.stringify({ eventType, mail: { messageId: mail.sesMessageId }, bounce: { bounceType: 'Transient' } }) }),
  }).then((res) => expect(res.status).toBe(200))
const open = (id: string) => fetch(`${server.url}/v1/t/${id}`).then((res) => res.arrayBuffer())
const emailTo = async (address: string) => (await server.db.select().from(schema.emails).where(sql`json_extract(${schema.emails.to}, '$[0]') = ${address}`))[0]

beforeAll(async () => {
  server = await startServer(config)
  await addTemplate(server.db)
  worker = createWorker(server.db, config)
  worker.start()
})
afterAll(async () => {
  await worker.stop()
  server.close()
})

it('a campaign counts what became of every email, also while it is still going out', async () => {
  const people: string[] = []
  for (const name of ['ana', 'ben', 'cleo', 'dan', 'eva']) people.push((await admin('POST', '/contacts', { email: `${name}@c.example`, tags: ['news'] })).id)
  const { id } = await admin('POST', '/campaigns', { name: 'C', templateId: 'basic', subject: 'S', audienceFilter: { tags: { contains: 'news' } } })

  // While the third person is written to, the first opens the mail and SES says that it arrived
  ses.beforeSend = async () => {
    if (ses.sent.length !== 2) return
    ses.beforeSend = undefined
    const first = await emailTo(ses.sent[0].Destination.ToAddresses[0])
    await open(first.id)
    await until(async () => expect((await admin('GET', `/campaigns/${id}`)).stats.opened).toBe(1))
    await report('Delivery', first)
  }
  // One of them unsubscribes after the campaign was sent off, and before it comes to them
  await worker.stop()
  await admin('POST', `/campaigns/${id}/send`)
  await server.db.update(schema.contacts).set({ unsubscribed: true }).where(eq(schema.contacts.id, people[2]))
  worker = createWorker(server.db, config)
  worker.start()
  await until(async () => expect((await admin('GET', `/campaigns/${id}`)).status).toBe('sent'))
  expect((await admin('GET', `/campaigns/${id}`)).stats).toEqual({ total: 5, sent: 4, delivered: 1, opened: 1, bounced: 0, complained: 0, failed: 1 })

  const mails = await Promise.all(ses.sent.map((mail) => emailTo(mail.Destination.ToAddresses[0])))
  // SES sends a report again when it is not sure that it arrived. An older one that comes late changes nothing
  await report('Delivery', mails[0])
  await report('Bounce', mails[1])
  await report('Bounce', mails[1])
  await report('Delivery', mails[1])
  await report('Delivery', mails[2])
  await report('Complaint', mails[2])
  await report('Delivery', mails[2])
  await open(mails[0].id)
  expect((await admin('GET', `/campaigns/${id}`)).stats).toEqual({ total: 5, sent: 4, delivered: 2, opened: 1, bounced: 1, complained: 1, failed: 1 })
  expect((await Promise.all(mails.map((mail) => admin('GET', `/emails/${mail.id}`)))).map(({ status }) => status)).toEqual(['delivered', 'bounced', 'complained', 'sent'])
  // Whole numbers, also as they are stored
  expect(JSON.stringify(await server.db.select({ stats: sql<string>`${schema.campaigns.stats} || ''` }).from(schema.campaigns))).not.toContain('.0')
})

it('a sequence and its steps count right when much happens at once', async () => {
  const sequence = await admin('POST', '/sequences', { name: 'S', steps: [{ type: 'email', templateId: 'basic', subject: 'One' }] })
  await admin('POST', `/sequences/${sequence.id}/activate`)
  const people = await Promise.all(Array.from({ length: 12 }, (_, i) => admin('POST', '/contacts', { email: `s${i}@c.example` })))
  await Promise.all(people.map(({ id }) => admin('POST', `/sequences/${sequence.id}/enroll`, { contactId: id })))
  await until(async () => expect((await admin('GET', `/sequences/${sequence.id}`)).stats).toEqual({ enrolled: 12, active: 0, completed: 12, exited: 0 }))

  const mails = await Promise.all(people.map(({ email }) => emailTo(email)))
  await Promise.all([...mails.map((mail) => report('Delivery', mail)), ...Array.from({ length: 5 }, () => open(mails[0].id)), open(mails[1].id)])
  await until(async () => expect((await emailTo('s0@c.example')).openCount).toBe(5))
  await until(async () => {
    const [step] = await server.db.select().from(schema.sequenceSteps).where(eq(schema.sequenceSteps.sequenceId, sequence.id))
    expect(step.stats).toEqual({ sent: 12, delivered: 12, opened: 2, bounced: 0, complained: 0 })
  })
})
