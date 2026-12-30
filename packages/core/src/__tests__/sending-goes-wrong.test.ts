import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'
import { handleSendCampaign } from '../workers/handlers/send-campaign.js'
import { handleProcessSequenceStep } from '../workers/handlers/process-sequence-step.js'
import { handleSendEmail } from '../workers/handlers/send-email.js'
import { addTemplate } from './helpers/template.js'

// What a caller hears and what is written down when mail cannot go out, or not all of it.

const config = { ...singleConfig, baseUrl: 'https://pigeons.example.com', openTracking: true }
let server: Awaited<ReturnType<typeof startServer>>
let count = 0
const admin = (method: string, path: string, body?: unknown) => server.call(server.defaultKey, method, path, body)
const code = (reply: { status: number; data: any }) => [reply.status, reply.data.error?.code]
const refusing = (name: string, message = name, $fault = 'client') => async () => {
  throw Object.assign(new Error(message), { name, $fault, $metadata: { httpStatusCode: 400 } })
}
const contact = async (more: Record<string, unknown> = {}) => (await admin('POST', '/contacts', { email: `person-${++count}@people.example`, ...more })).data
const row = async (id: string) => (await server.db.select().from(schema.emails).where(eq(schema.emails.id, id)))[0]

beforeAll(async () => {
  server = await startServer(config)
  await addTemplate(server.db)
  await admin('POST', '/agents', { handle: 'atlas', email: 'atlas@example.com', policy: { outbound: 'allow' } })
})
afterAll(() => server.close())
beforeEach(() => {
  ses.sent.length = 0
  ses.beforeSend = undefined
})

describe('an agent whose message SES refuses', () => {
  const send = () => admin('POST', '/agents/atlas/messages', { to: `a-${++count}@b.example`, subject: 'S', text: 'T' })

  it('hears why, so that it does not take it for a fault of the server and try again', async () => {
    ses.beforeSend = refusing('MessageRejected', 'Email address is not verified.')
    const refused = await send()
    expect(code(refused)).toEqual([422, 'ses_refused'])
    expect(refused.data.error.message).toContain('Email address is not verified.')
    for (const name of ['MailFromDomainNotVerifiedException', 'AccountSuspendedException', 'SendingPausedException']) {
      ses.beforeSend = refusing(name)
      expect([name, ...code(await send())]).toEqual([name, 422, 'ses_refused'])
    }
  })

  it('is told to wait when SES is asked too often', async () => {
    ses.beforeSend = refusing('TooManyRequestsException')
    expect(code(await send())).toEqual([429, 'ses_busy'])
  })

  it('is not told about the account when the server itself may not send', async () => {
    ses.beforeSend = refusing('AccessDeniedException', 'User: arn:aws:iam::111122223333:user/pigeons is not authorized to perform: ses:SendEmail')
    const { status, data } = await send()
    expect(status).toBe(500)
    expect(JSON.stringify(data)).not.toMatch(/arn:|111122223333/)
  })
})

describe('a batch', () => {
  it('goes out whole or not at all, so that sending it again after an error repeats nothing', async () => {
    const good = () => ({ to: `batch-${++count}@b.example`, subject: 'S', text: 'T' })
    const before = [(await server.db.select().from(schema.emails)).length, (await server.db.select().from(schema.jobs)).length]
    for (const [bad, status] of [[{ to: 'x@b.example', subject: 'S' }, 400], [{ to: 'x@b.example', text: 'T' }, 400], [{ to: 'x@b.example', templateId: 'missing' }, 404], [{ ...good(), from: 'x@not-ours.example' }, null]] as const) {
      const reply = await admin('POST', '/emails/batch', [good(), good(), bad])
      if (status === null && reply.status < 300) continue
      expect([bad, reply.status]).toEqual([bad, status ?? reply.status])
      expect([(await server.db.select().from(schema.emails)).length, (await server.db.select().from(schema.jobs)).length]).toEqual(before)
    }
  })

  it('sends each at its own time', async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const { data } = await admin('POST', '/emails/batch', [{ to: 'now@b.example', subject: 'S', text: 'T' }, { to: 'later@b.example', subject: 'S', text: 'T', scheduledAt: at }])
    const jobs = await server.db.select().from(schema.jobs)
    const due = data.map((one: { id: string }) => jobs.find((job) => (job.payload as any).emailId === one.id)!.runAt)
    expect([due[0] <= new Date().toISOString(), due[1], (await row(data[1].id)).scheduledAt]).toEqual([true, at, at])
  })

  it('can use templates, by name or id, each with data of its own', async () => {
    const { data: template } = await admin('POST', '/templates', { slug: `hello-${++count}`, name: 'Hello', subject: 'Hello {{name}}', body: 'function Template({ name }) { return <p>Dear {name}</p> }' })
    const { status, data } = await admin('POST', '/emails/batch', [
      { to: 'a@b.example', templateId: template.slug, data: { name: 'Ana' } },
      { to: 'b@b.example', templateId: template.id, data: { name: 'Bo' }, subject: 'Just for you' },
    ])
    expect(status).toBe(201)
    const rows = await Promise.all((data.data ?? data).map((one: { id: string }) => row(one.id)))
    expect(rows.map((one) => [one.subject, one.html?.includes(one.to[0] === 'a@b.example' ? 'Ana' : 'Bo'), one.templateId])).toEqual([['Hello Ana', true, template.id], ['Just for you', true, template.id]])
  })
})

describe('a campaign', () => {
  async function campaign(contacts: string[], more: Record<string, unknown> = {}) {
    const { data: template } = await admin('POST', '/templates', { slug: `news-${++count}`, name: 'N', subject: 'News', body: 'function Template() { return <html><body><p>News</p></body></html> }' })
    const { data } = await admin('POST', '/campaigns', { name: 'News', templateId: template.id, ...more })
    await server.db.update(schema.campaigns).set({ status: 'sending' }).where(eq(schema.campaigns.id, data.id))
    return { id: data.id as string, run: () => handleSendCampaign(server.db, config, { campaignId: data.id, contactIds: contacts }), read: async () => (await admin('GET', `/campaigns/${data.id}`)).data }
  }

  it('goes on after an address that failed, and counts it as failed', async () => {
    const people = [await contact(), await contact(), await contact()]
    const news = await campaign(people.map(({ id }) => id))
    let sends = 0
    ses.beforeSend = async () => {
      if (++sends === 1) await refusing('MessageRejected')()
    }
    await news.run()
    expect((await news.read()).stats).toMatchObject({ sent: 2, failed: 1 })
  })

  it('stops in the middle when it is canceled, and stays canceled', async () => {
    const people = await Promise.all(Array.from({ length: 15 }, () => contact()))
    const news = await campaign(people.map(({ id }) => id))
    let sends = 0
    ses.beforeSend = async () => {
      if (++sends === 3) await admin('POST', `/campaigns/${news.id}/cancel`, {})
    }
    await news.run()
    expect(ses.sent.length).toBeLessThanOrEqual(10)
    expect((await news.read()).status).toBe('cancelled')

    // Also when it was canceled during the last part, after which there is no next one to notice it
    const short = await campaign([(await contact()).id, (await contact()).id])
    ses.beforeSend = async () => void (await admin('POST', `/campaigns/${short.id}/cancel`, {}))
    await short.run()
    expect((await short.read()).status).toBe('cancelled')
  })

  it('leaves out who unsubscribed from its topic, and counts who opened it, once', async () => {
    const { data: topic } = await admin('POST', '/topics', { name: `Topic ${++count}` })
    const [reads, left] = [await contact(), await contact()]
    await server.db.update(schema.contacts).set({ unsubscribedTopics: [topic.id] }).where(eq(schema.contacts.id, left.id))
    const news = await campaign([reads.id, left.id], { topicId: topic.id })
    await news.run()
    expect(ses.sent.map((mail) => mail.Destination.ToAddresses).flat()).toEqual([reads.email])

    const pixel = /https:\/\/pigeons\.example\.com(\/v1\/t\/msg_\w+)/.exec(JSON.stringify(ses.sent[0]))![1]
    for (let opened = 0; opened < 3; opened++) await fetch(`${server.url}${pixel}`)
    await until(async () => expect((await news.read()).stats.opened).toBe(1))
  })
})

describe('a sequence', () => {
  async function sequence(steps: unknown[]) {
    const { data, status } = await admin('POST', '/sequences', { name: `S${++count}`, steps })
    if (status >= 300) return { status, data }
    await admin('POST', `/sequences/${data.id}/activate`, {})
    const person = await contact()
    const { data: enrollment } = await admin('POST', `/sequences/${data.id}/enroll`, { contactId: person.id })
    const { data: full } = await admin('GET', `/sequences/${data.id}`)
    return { status, data: full, enrollment, person, run: (at = 0) => handleProcessSequenceStep(server.db, config, { enrollmentId: enrollment.id, stepId: full.steps[at].id }) }
  }
  const jobsFor = async (enrollmentId: string) => (await server.db.select().from(schema.jobs)).filter((job) => (job.payload as any).enrollmentId === enrollmentId)

  it.each(['1 day', '2w', '1.5h', 'soon', '-1d', '', '1D'])('refuses the delay "%s", which would otherwise be no delay at all', async (delayDuration) => {
    expect((await sequence([{ type: 'delay', delayDuration }, { type: 'email', templateId: 'basic', subject: 'S' }])).status).toBe(400)
  })

  it.each([['30s', 30], ['5m', 300], ['2h', 7200], ['1d', 86_400]])('waits %s before the step after it', async (delayDuration, seconds) => {
    const { enrollment, run } = await sequence([{ type: 'delay', delayDuration }, { type: 'email', templateId: 'basic', subject: 'S' }])
    const known = (await jobsFor(enrollment!.id)).map((job) => job.id)
    await run!()
    const [next] = (await jobsFor(enrollment!.id)).filter((job) => !known.includes(job.id))
    expect(Math.abs((new Date(next.runAt).getTime() - Date.now()) / 1000 - (seconds as number))).toBeLessThan(5)
  })

  it('tries a step again in an hour when sending is paused, and does not lose the person', async () => {
    const { enrollment, run } = await sequence([{ type: 'email', templateId: 'basic', subject: 'S' }])
    const known = (await jobsFor(enrollment!.id)).map((job) => job.id)
    await admin('POST', '/organization/sending/pause', {})
    await run!()
    await admin('POST', '/organization/sending/resume', {})
    const again = (await jobsFor(enrollment!.id)).filter((job) => !known.includes(job.id))
    expect(ses.sent).toEqual([])
    expect(again).toHaveLength(1)
    expect((new Date(again[0].runAt).getTime() - Date.now()) / 60_000).toBeGreaterThan(55)
  })

  it('writes down that a step failed, and counts opens on the step', async () => {
    const { data: template } = await admin('POST', '/templates', { slug: `step-${++count}`, name: 'N', subject: 'Step', body: 'function Template() { return <html><body><p>Hi</p></body></html> }' })
    const first = await sequence([{ type: 'email', templateId: template.id }])
    ses.beforeSend = refusing('MessageRejected')
    await first.run!()
    expect((await server.db.select().from(schema.emails)).filter((mail) => mail.to[0] === first.person!.email).map((mail) => mail.status)).toEqual(['failed'])

    ses.beforeSend = undefined
    const second = await sequence([{ type: 'email', templateId: template.id }])
    await second.run!()
    const [mail] = (await server.db.select().from(schema.emails)).filter((one) => one.to[0] === second.person!.email)
    await fetch(`${server.url}/v1/t/${mail.id}`)
    await until(async () => {
      const [step] = await server.db.select().from(schema.sequenceSteps).where(eq(schema.sequenceSteps.id, second.data.steps[0].id))
      expect(step.stats).toMatchObject({ sent: 1, opened: 1 })
    })
  })
})

describe('a single email', () => {
  it('is not sent when everyone it is for was taken off since it was accepted', async () => {
    const to = `gone-${++count}@b.example`
    const { data } = await admin('POST', '/emails', { to, subject: 'S', text: 'T' })
    await admin('POST', '/suppressions', { address: to })
    await handleSendEmail(server.db, config, { emailId: data.id })
    expect(ses.sent).toEqual([])
    expect((await row(data.id)).status).toBe('failed')
  })
})

describe('the picture that counts opens', () => {
  it('counts no more than a hundred a second from one address, and is still served', async () => {
    const { data } = await admin('POST', '/emails', { to: 'a@b.example', subject: 'S', html: '<p>T</p>', trackOpens: true })
    // All in one second, however long this machine takes for them. A minute ahead, so that nothing before counts along
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    try {
      for (let at = 0; at < 160; at++) expect((await fetch(`${server.url}/v1/t/${data.id}`)).status).toBe(200)
      await until(async () => expect((await row(data.id)).openCount).toBe(100))
    } finally {
      now.mockRestore()
    }
  })
})

describe('the headers of a message', () => {
  const headersOf = (mail: any) => Object.fromEntries((mail.Content.Simple.Headers ?? []).map((one: { Name: string; Value: string }) => [one.Name.toLowerCase(), one.Value]))

  it('keep an answer in its conversation, in the mail program of the person and here', async () => {
    const { data: bot } = await admin('POST', '/agents', { handle: 'thread', email: 'thread@example.com', policy: { outbound: 'allow' } })
    const send = (body: Record<string, unknown>) => admin('POST', '/agents/thread/messages', { to: 'ana@partner.example', text: 'T', ...body })
    const first = (await send({ subject: 'Rechnung für März' })).data
    // SES gives the message this id, and this is the one Ana's mail program knows
    expect(first.messageId).toMatch(/^<0100[0-9a-z-]+@email\.amazonses\.com>$/)
    expect(headersOf(ses.sent[0])).not.toHaveProperty('message-id')
    expect(headersOf(ses.sent[0])).not.toHaveProperty('in-reply-to')

    const follow = (await send({ inReplyTo: first.id, text: 'And one more thing' })).data
    expect(headersOf(ses.sent[1])).toMatchObject({ 'in-reply-to': first.messageId, references: first.messageId })
    expect(follow.threadId).toBe(first.threadId)

    // Ana answers and changes the subject, so only the ids say where it belongs
    const { resolveThread } = await import('../services/threading.js')
    const answer = await resolveThread(server.db, 'org_default', bot.email.inboxId, { inReplyTo: follow.messageId, references: [first.messageId, follow.messageId], subject: 'Something else', from: 'ana@partner.example', to: ['thread@example.com'] })
    expect(answer).toEqual({ threadId: first.threadId, isNew: false })
  })

  it('that an email brings are sent, and refused at once when SES would not take them', async () => {
    const email = (headers: Record<string, string>) => admin('POST', '/emails', { to: 'a@b.example', subject: 'S', text: 'T', headers })
    const { data } = await email({ 'X-Campaign': 'spring', 'Message-ID': '<mine@b.example>' })
    await handleSendEmail(server.db, config, { emailId: data.id })
    // A single email is no newsletter: it offers no way out that nobody listens to
    expect(headersOf(ses.sent[0])).toEqual({ 'x-campaign': 'spring' })
    for (const headers of [{ 'X-A': 'zwei\r\nBcc: x@y.example' }, { 'X-Ä': 'a' }, { 'X-A': 'für' }, { 'X A': 'a' }, { 'X-A': 'a'.repeat(996) }, Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`X-${i}`, 'a']))]) {
      expect([Object.keys(headers)[0], (await email(headers)).status]).toEqual([Object.keys(headers)[0], 400])
    }
  })

  it('let people leave a campaign with one click', async () => {
    const person = await contact()
    const { data: template } = await admin('POST', '/templates', { slug: `leave-${++count}`, name: 'N', subject: 'News', body: '<p>Hi</p>' })
    const { data } = await admin('POST', '/campaigns', { name: 'News', templateId: template.id })
    await server.db.update(schema.campaigns).set({ status: 'sending' }).where(eq(schema.campaigns.id, data.id))
    await handleSendCampaign(server.db, config, { campaignId: data.id, contactIds: [person.id] })
    expect(headersOf(ses.sent[0])).toMatchObject({ 'list-unsubscribe': expect.stringMatching(/^<https:\/\/pigeons\.example\.com\/v1\/u\/[\w-]+>$/), 'list-unsubscribe-post': 'List-Unsubscribe=One-Click' })
  })
})
