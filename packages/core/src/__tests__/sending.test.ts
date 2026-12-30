import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))
vi.mock('../services/sns.js', () => ({
  SnsRejectedError: class extends Error {},
  createSnsVerifier: () => ({ verify: async (body: unknown) => body, confirmSubscription: async () => {} }),
}))

import { multiConfig, singleConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import * as schema from '../db/schema.js'
import { handleSendEmail } from '../workers/handlers/send-email.js'
import { handleSendCampaign } from '../workers/handlers/send-campaign.js'
import { addTemplate } from './helpers/template.js'

// Every organization on a server sends through one SES account, and AWS pauses that account for everyone when too
// much of its mail bounces or is reported as spam. These are the things that keep one sender from causing that.

type Server = Awaited<ReturnType<typeof startServer>>
let server: Server
let count = 0
const admin = (method: string, path: string, body?: unknown) => server.call(server.defaultKey, method, path, body)

/** What SES reports about a message that was sent. */
const report = (base: Server, sesMessageId: string | null, event: Record<string, unknown>) =>
  fetch(`${base.url}/v1/internal/ses/events`, {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ Type: 'Notification', Message: JSON.stringify({ mail: { messageId: sesMessageId }, ...event }) }),
  }).then((res) => res.json())
const bounce = (addresses: string[], bounceType = 'Permanent') => ({
  eventType: 'Bounce', bounce: { bounceType, bounceSubType: 'NoEmail', bouncedRecipients: addresses.map((emailAddress) => ({ emailAddress })) },
})
const complaint = (addresses: string[]) => ({
  eventType: 'Complaint', complaint: { complainedRecipients: addresses.map((emailAddress) => ({ emailAddress })) },
})

/** Sends a single email and has the worker's part done at once. Returns the row as it is afterwards. */
async function email(base: Server, key: string, to: string | string[], more: Record<string, unknown> = {}) {
  const reply = await base.call(key, 'POST', '/emails', { to, subject: 'S', text: `T${++count}`, ...more })
  if (reply.status !== 201) return { reply, row: null }
  await handleSendEmail(base.db, singleConfig, { emailId: reply.data.id })
  const [row] = await base.db.select().from(schema.emails).where(eq(schema.emails.id, reply.data.id))
  return { reply, row }
}

async function agent(options: Record<string, unknown> = {}) {
  const handle = `sender-${++count}`
  await admin('POST', '/agents', { handle, email: `${handle}@example.com`, policy: { outbound: 'allow' }, ...options })
  const { data: key } = await admin('POST', '/api-keys', { name: handle, agent: handle })
  const send = (to: string | string[], more: Record<string, unknown> = {}) =>
    server.call(key.key, 'POST', '/agents/me/messages', { to, subject: 'S', text: `T${++count}`, ...more })
  return { handle, key: key.key as string, send }
}

/** Sets what the organization has sent and got back today, as if it had happened. */
const record = (base: Server, organizationId: string, counts: { recipients: number; outside?: number; bounces?: number; complaints?: number }) =>
  base.db.update(schema.sendingCounters).set({ bounces: 0, complaints: 0, outside: counts.recipients, ...counts }).where(eq(schema.sendingCounters.organizationId, organizationId))

beforeAll(async () => {
  server = await startServer(singleConfig)
  await addTemplate(server.db)
})
afterAll(() => server.close())
beforeEach(async () => {
  ses.sent.length = 0
  await server.db.update(schema.organizations).set({ sendingStatus: 'active', sendingPausedReason: null, sendingWarnedAt: null, dailyRecipientLimit: null })
})

describe('an address that bounced for good', () => {
  it('is refused by every way of sending, until an operator takes it off the list', async () => {
    const gone = 'gone@elsewhere.example'
    const first = await email(server, server.defaultKey, gone)
    expect(first.row!.status).toBe('sent')
    await report(server, first.row!.sesMessageId, bounce([gone]))
    expect((await admin('GET', '/suppressions')).data.data).toMatchObject([{ address: gone, reason: 'bounce', detail: 'NoEmail' }])

    // a single email, alone and next to others, and a batch as a whole
    for (const to of [gone, ['fine@elsewhere.example', 'Gone@Elsewhere.example']]) {
      const { reply } = await email(server, server.defaultKey, to)
      expect([reply.status, reply.data.error.code]).toEqual([422, 'recipient_suppressed'])
    }
    const copy = await email(server, server.defaultKey, 'fine@elsewhere.example', { bcc: [gone] })
    expect(copy.reply.data.error.code).toBe('recipient_suppressed')
    const before = (await server.db.select().from(schema.emails)).length
    const batch = await admin('POST', '/emails/batch', [{ to: 'fine@elsewhere.example', subject: 'S', text: 'T' }, { to: gone, subject: 'S', text: 'T' }])
    expect(batch.data.error.code).toBe('recipient_suppressed')
    expect((await server.db.select().from(schema.emails)).length).toBe(before)

    // an agent, and an operator writing from the agent's mailbox
    const bot = await agent()
    const refused = await bot.send(gone)
    expect([refused.status, refused.data.error.code]).toEqual([422, 'recipient_suppressed'])
    expect((await bot.send('fine@elsewhere.example', { cc: [gone] })).status).toBe(422)
    expect((await admin('POST', `/agents/${bot.handle}/messages`, { to: gone, subject: 'S', text: 'T' })).status).toBe(422)
    expect((await admin('GET', `/audit?action=message.refused&agent=${bot.handle}`)).data.data[0].detail).toEqual({ code: 'recipient_suppressed' })
    expect(ses.sent).toHaveLength(1)

    // a campaign and a sequence leave the address out
    const contact = (await admin('POST', '/contacts', { email: gone, tags: ['gone'] })).data
    await admin('POST', '/contacts', { email: 'reader@elsewhere.example', tags: ['gone'] })
    const campaign = (await admin('POST', '/campaigns', { name: 'C', templateId: 'basic', subject: 'News', audienceFilter: { tags: { contains: 'gone' } } })).data
    await admin('POST', `/campaigns/${campaign.id}/send`)
    const [job] = await server.db.select().from(schema.jobs).where(eq(schema.jobs.type, 'send_campaign'))
    await handleSendCampaign(server.db, singleConfig, job.payload as Record<string, unknown>)
    const written = ses.sent.map((sent) => sent.Destination.ToAddresses[0])
    expect(written).toContain('reader@elsewhere.example')
    expect(written.filter((address) => address === gone)).toHaveLength(1)
    expect(contact.id).toBeTruthy()

    // taken off the list, it is written to again
    expect((await admin('DELETE', `/suppressions/${encodeURIComponent(gone)}`)).data.deleted).toBe(true)
    expect((await email(server, server.defaultKey, gone)).row!.status).toBe('sent')
  })

  it('stops an email that was accepted before the bounce', async () => {
    const queued = await admin('POST', '/emails', { to: 'late@elsewhere.example', subject: 'S', text: 'T', scheduledAt: new Date(Date.now() + 60_000).toISOString() })
    await admin('POST', '/suppressions', { address: 'late@elsewhere.example', note: 'Asked us to stop' })
    await handleSendEmail(server.db, singleConfig, { emailId: queued.data.id })
    expect((await admin('GET', `/emails/${queued.data.id}`)).data.status).toBe('failed')
    expect(ses.sent).toHaveLength(0)
  })

  it('is not taken from a bounce that may pass, such as a full mailbox', async () => {
    const sent = await email(server, server.defaultKey, 'full@elsewhere.example')
    await report(server, sent.row!.sesMessageId, bounce(['full@elsewhere.example'], 'Transient'))
    expect((await email(server, server.defaultKey, 'full@elsewhere.example')).row!.status).toBe('sent')
  })

  it('is found and taken off the list by its address, also when only its hash is kept', async () => {
    const person = 'forgotten@elsewhere.example'
    await admin('POST', '/organization/erase', { address: person })
    expect((await admin('GET', `/suppressions/${encodeURIComponent(person)}`)).data).toMatchObject({ address: person, reason: 'manual' })
    expect((await admin('GET', '/suppressions')).data.data.map((entry: { address: string }) => entry.address)).not.toContain(person)
    expect((await admin('DELETE', `/suppressions/${encodeURIComponent('Forgotten@Elsewhere.example')}`)).status).toBe(200)
    expect((await email(server, server.defaultKey, person)).row!.status).toBe('sent')
    expect(JSON.stringify((await admin('GET', '/audit?action=suppression.removed')).data.data)).not.toContain(person)
  })

  it('is a list that an agent key can neither read nor change', async () => {
    const bot = await agent()
    for (const [method, path] of [['GET', '/suppressions'], ['POST', '/suppressions'], ['DELETE', '/suppressions/x@y.example'], ['GET', '/organization/sending'], ['POST', '/organization/sending/resume']]) {
      expect([path, (await server.call(bot.key, method, path, method === 'POST' ? { address: 'x@y.example' } : undefined)).status]).toEqual([path, 403])
    }
  })
})

describe('a message an agent sent', () => {
  it('says what became of it, and a later report does not make it look better', async () => {
    const bot = await agent()
    const sent = (await bot.send(['there@elsewhere.example', 'nobody@elsewhere.example'])).data
    const [row] = await server.db.select().from(schema.inboxMessages).where(eq(schema.inboxMessages.id, sent.id))
    await report(server, row.sesMessageId, bounce(['nobody@elsewhere.example']))
    await report(server, row.sesMessageId, { eventType: 'Delivery', delivery: { timestamp: 't' } })
    const seen = (await server.call(bot.key, 'GET', `/agents/me/messages/${sent.id}`)).data
    expect(seen).toMatchObject({ deliveryStatus: 'bounced', failedRecipients: ['nobody@elsewhere.example'] })
    // and the agent's next message to that address is refused
    expect((await bot.send('nobody@elsewhere.example')).data.error.code).toBe('recipient_suppressed')
  })
})

describe('someone who unsubscribed', () => {
  it('is not written to, however the address is spelled', async () => {
    await admin('POST', '/contacts', { email: 'Reader.One@elsewhere.example' })
    await server.db.update(schema.contacts).set({ unsubscribed: true }).where(eq(schema.contacts.email, 'Reader.One@elsewhere.example'))
    for (const to of ['Reader.One@elsewhere.example', 'reader.one@elsewhere.example', 'READER.ONE@ELSEWHERE.EXAMPLE']) {
      expect([to, (await email(server, server.defaultKey, to)).row!.status]).toEqual([to, 'failed'])
    }
    expect(ses.sent).toHaveLength(0)
    // A copy is mail to that person as well
    const copied = await email(server, server.defaultKey, 'other@elsewhere.example', { cc: ['reader.one@elsewhere.example'], bcc: ['READER.ONE@elsewhere.example'] })
    expect(copied.row!.status).toBe('sent')
    expect(ses.sent[0].Destination).toEqual({ ToAddresses: ['other@elsewhere.example'] })
  })

  it('by reporting a message as spam, is marked on the contact whatever its spelling there', async () => {
    await admin('POST', '/contacts', { email: 'Loud.Reader@elsewhere.example' })
    const sent = await email(server, server.defaultKey, 'loud.reader@elsewhere.example')
    await report(server, sent.row!.sesMessageId, complaint(['loud.reader@elsewhere.example']))
    const [contact] = await server.db.select().from(schema.contacts).where(eq(schema.contacts.email, 'Loud.Reader@elsewhere.example'))
    expect(contact).toMatchObject({ unsubscribed: true, complained: true })
  })
})

describe('an organization whose mail comes back too often', () => {
  const sentOne = async () => (await email(server, server.defaultKey, `ok${++count}@elsewhere.example`)).row!

  it('is paused when 5 in 100 bounce, and everything it sends is refused until an operator resumes it', async () => {
    const row = await sentOne()
    await record(server, 'org_default', { recipients: 1000, bounces: 49 })
    await report(server, row.sesMessageId, bounce(['b1@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data).toMatchObject({
      status: 'paused', pausedReason: 'bounce_rate', lastDays: { recipients: 1000, outsideRecipients: 1000, bounces: 50, bounceRate: 0.05 },
    })

    const refused = await email(server, server.defaultKey, 'anyone@elsewhere.example')
    expect([refused.reply.status, refused.reply.data.error.code]).toEqual([403, 'sending_paused'])
    const bot = await agent()
    expect((await bot.send('anyone@elsewhere.example')).data.error.code).toBe('sending_paused')
    expect(ses.sent).toHaveLength(1)

    expect((await admin('POST', '/organization/sending/resume')).data.status).toBe('active')
    const again = await sentOne()
    expect(again.status).toBe('sent')
    // It starts with a clean record: one more bounce does not pause it at once
    await report(server, again.sesMessageId, bounce(['b2@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data.status).toBe('active')
  })

  it('is paused when 1 in 1000 is reported as spam, and warned before that', async () => {
    const row = await sentOne()
    await record(server, 'org_default', { recipients: 4000, complaints: 1 })
    await report(server, row.sesMessageId, complaint(['c1@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data.status).toBe('active')
    expect((await admin('GET', '/audit?action=sending.warning')).data.data.length).toBeGreaterThan(0)
    await record(server, 'org_default', { recipients: 4000, complaints: 3 })
    await report(server, row.sesMessageId, complaint(['c2@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data).toMatchObject({ status: 'paused', pausedReason: 'complaint_rate' })
    await admin('POST', '/organization/sending/resume')
  })

  it('is warned only when there is something to warn about, and once a day', async () => {
    const warnings = async () => (await admin('GET', '/audit?action=sending.warning&limit=100')).data.data.length
    const row = await sentOne()
    const before = await warnings()
    // One in a hundred bounces, which is normal
    await record(server, 'org_default', { recipients: 1000, bounces: 9 })
    await report(server, row.sesMessageId, bounce(['w1@elsewhere.example']))
    expect(await warnings()).toBe(before)
    await record(server, 'org_default', { recipients: 1000, bounces: 29 })
    await report(server, row.sesMessageId, bounce(['w2@elsewhere.example']))
    await report(server, row.sesMessageId, bounce(['w3@elsewhere.example']))
    expect(await warnings()).toBe(before + 1)
    expect((await admin('GET', '/organization/sending')).data.status).toBe('active')
  })

  it('cannot water down its bounces with mail to its own domains', async () => {
    const row = await sentOne()
    // 100,000 messages to itself, 200 to others, and 20 of those bounced
    await record(server, 'org_default', { recipients: 100_200, outside: 200, bounces: 19 })
    await report(server, row.sesMessageId, bounce(['b4@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data).toMatchObject({ status: 'paused', lastDays: { bounceRate: 0.1 } })
    await admin('POST', '/organization/sending/resume')
  })

  it('is not paused for bounces of mail this server never sent', async () => {
    await sentOne()
    await record(server, 'org_default', { recipients: 100, bounces: 0 })
    // Another program on the same AWS account, whose reports arrive here as well
    for (let i = 0; i < 10; i++) await report(server, `not-ours-${i}`, bounce([`stranger${i}@elsewhere.example`]))
    expect((await admin('GET', '/organization/sending')).data).toMatchObject({ status: 'active', lastDays: { bounces: 0 } })
    // The address is gone all the same, so nothing is sent there
    expect((await admin('GET', `/suppressions/${encodeURIComponent('stranger3@elsewhere.example')}`)).status).toBe(200)
  })

  it('is not judged before it has sent to 100 recipients', async () => {
    const row = await sentOne()
    await record(server, 'org_default', { recipients: 99, bounces: 40 })
    await report(server, row.sesMessageId, bounce(['b3@elsewhere.example']))
    expect((await admin('GET', '/organization/sending')).data.status).toBe('active')
  })

  it('is left alone when the operator turned the pause off, but its bounces are still kept from being written to', async () => {
    const quiet = await startServer({ ...singleConfig, sendingProtection: false })
    try {
      const sent = await email(quiet, quiet.defaultKey, 'x@elsewhere.example')
      await record(quiet, 'org_default', { recipients: 1000, bounces: 500 })
      await report(quiet, sent.row!.sesMessageId, bounce(['b@elsewhere.example']))
      expect((await quiet.call(quiet.defaultKey, 'GET', '/organization/sending')).data.status).toBe('active')
      expect((await email(quiet, quiet.defaultKey, 'b@elsewhere.example')).reply.data.error.code).toBe('recipient_suppressed')
    } finally {
      quiet.close()
    }
  })
})

describe('everything an agent sends', () => {
  it('stops at its limit for the hour and for the day', async () => {
    const hourly = await agent({ limits: { messagesPerHour: 2 } })
    const replies = [await hourly.send('a@elsewhere.example'), await hourly.send('b@elsewhere.example'), await hourly.send('c@elsewhere.example')]
    expect(replies.map((reply) => reply.status)).toEqual([201, 201, 429])
    expect(replies[2].data.error.code).toBe('hour_limit')

    const daily = await agent({ limits: { messagesPerDay: 1 } })
    await daily.send('a@elsewhere.example')
    expect((await daily.send('b@elsewhere.example')).data.error.code).toBe('day_limit')
    expect((await admin('GET', `/agents/${daily.handle}`)).data.limits).toMatchObject({ messagesPerHour: 50, messagesPerDay: 1 })
  })
})

describe('on a server with several organizations', () => {
  let shared: Server
  const platform = (method: string, path: string, body?: unknown) => shared.call(PLATFORM_KEY, method, path, body)
  async function organization(name: string, domain: string, more: Record<string, unknown> = {}) {
    const { data } = await platform('POST', '/organizations', { name, ...more })
    const call = (method: string, path: string, body?: unknown) => shared.call(data.apiKey, method, path, body)
    const added = await call('POST', '/domains', { domain })
    expect(added.status).toBe(201)
    expect((await call('GET', `/domains/${added.data.id}/verify`)).data.verificationStatus).toBe('verified')
    const send = (to: string | string[], extra: Record<string, unknown> = {}) =>
      call('POST', '/emails', { from: `app@${domain}`, to, subject: 'S', text: `T${++count}`, ...extra })
    return { id: data.id as string, key: data.apiKey as string, call, send, created: data }
  }

  beforeAll(async () => {
    shared = await startServer(multiConfig)
  })
  afterAll(() => shared.close())

  it('a new organization may write to 200 outside recipients a day, and only the operator changes that', async () => {
    const org = await organization('Fresh', 'fresh.example')
    expect(org.created.dailyRecipientLimit).toBe(200)
    expect((await org.call('GET', '/organization/sending')).data.dailyRecipientLimit).toBe(200)
    await org.call('PATCH', '/organization', { dailyRecipientLimit: 1_000_000 })
    expect((await org.call('GET', '/organization/sending')).data.dailyRecipientLimit).toBe(200)

    await platform('PATCH', `/organizations/${org.id}`, { dailyRecipientLimit: 3 })
    // Its own people do not count
    for (let i = 0; i < 5; i++) expect((await org.send(`colleague${i}@fresh.example`)).status).toBe(201)
    expect((await org.send(['one@elsewhere.example', 'two@elsewhere.example'])).status).toBe(201)
    const over = await org.send(['three@elsewhere.example', 'four@elsewhere.example'])
    expect([over.status, over.data.error.code]).toEqual([429, 'daily_limit'])
    expect((await org.send('three@elsewhere.example')).status).toBe(201)
    expect((await org.send('four@elsewhere.example')).status).toBe(429)
    expect((await org.call('GET', '/organization/sending')).data.today).toEqual({ recipients: 8, outsideRecipients: 3 })

    await platform('PATCH', `/organizations/${org.id}`, { dailyRecipientLimit: null })
    expect((await org.send('four@elsewhere.example')).status).toBe(201)
  })

  it('a domain counts as its own only once it is verified', async () => {
    const org = await organization('Claimer', 'claimer.example', { dailyRecipientLimit: 2 })
    // Anyone can add a name. Without the DNS records it is not theirs
    expect((await org.call('POST', '/domains', { domain: 'bigmail.example' })).status).toBe(201)
    const replies = []
    for (let i = 0; i < 4; i++) replies.push((await org.send(`person${i}@bigmail.example`)).status)
    expect(replies).toEqual([201, 201, 429, 429])
    expect((await org.call('GET', '/organization/sending')).data.today).toEqual({ recipients: 2, outsideRecipients: 2 })
  })

  it('requests at the same moment do not get past the limit', async () => {
    const org = await organization('Hasty', 'hasty.example', { dailyRecipientLimit: 4 })
    const replies = await Promise.all(Array.from({ length: 12 }, (_, i) => org.send(`p${i}@elsewhere.example`)))
    expect(replies.filter((reply) => reply.status === 201)).toHaveLength(4)
  })

  it('a paused organization cannot resume itself, and the others go on sending', async () => {
    const [bad, good] = [await organization('Careless', 'careless.example'), await organization('Careful', 'careful.example')]
    const sent = await bad.send('x@elsewhere.example')
    await handleSendEmail(shared.db, multiConfig, { emailId: sent.data.id })
    const [row] = await shared.db.select().from(schema.emails).where(eq(schema.emails.id, sent.data.id))
    await record(shared, bad.id, { recipients: 500, outside: 150, bounces: 30 })
    await report(shared, row.sesMessageId, bounce(['y@elsewhere.example']))

    expect((await bad.send('z@elsewhere.example')).data.error.code).toBe('sending_paused')
    expect((await bad.call('POST', '/organization/sending/resume')).data.error.code).toBe('platform_key_required')
    expect((await bad.call('GET', '/organization/sending')).data.status).toBe('paused')
    expect((await good.send('z@elsewhere.example')).status).toBe(201)
    // The bounce of one organization says nothing about another
    expect((await good.send('y@elsewhere.example')).status).toBe(201)
    expect((await good.call('GET', '/suppressions')).data.data).toEqual([])

    expect((await platform('GET', `/organizations/${bad.id}/sending`)).data.pausedReason).toBe('bounce_rate')
    expect((await platform('POST', `/organizations/${bad.id}/sending/resume`)).data.status).toBe('active')
    expect((await bad.send('z@elsewhere.example')).status).toBe(201)
    expect((await platform('POST', `/organizations/${good.id}/sending/pause`)).data).toMatchObject({ status: 'paused', pausedReason: 'operator' })
    expect((await good.send('z@elsewhere.example')).status).toBe(403)
  })

  it('a campaign that fills the day stops there, and goes on with the rest when it is resumed', async () => {
    const org = await organization('Lister', 'lister.example', { dailyRecipientLimit: 2 })
    await addTemplate(shared.db, org.id)
    await org.call('POST', '/contacts/batch', Array.from({ length: 5 }, (_, i) => ({ email: `reader${i}@elsewhere.example` })))
    const campaign = (await org.call('POST', '/campaigns', { name: 'C', templateId: 'basic', subject: 'News', fromEmail: 'app@lister.example' })).data
    await org.call('POST', `/campaigns/${campaign.id}/send`)
    const run = async () => {
      const jobs = await shared.db.select().from(schema.jobs).where(and(eq(schema.jobs.organizationId, org.id), eq(schema.jobs.type, 'send_campaign')))
      await handleSendCampaign(shared.db, multiConfig, jobs.at(-1)!.payload as Record<string, unknown>)
      return (await org.call('GET', `/campaigns/${campaign.id}`)).data
    }
    ses.sent.length = 0
    expect(await run()).toMatchObject({ status: 'paused', stats: { sent: 2 } })
    await platform('PATCH', `/organizations/${org.id}`, { dailyRecipientLimit: null })
    expect((await org.call('POST', `/campaigns/${campaign.id}/resume`)).status).toBe(200)
    expect(await run()).toMatchObject({ status: 'sent', stats: { sent: 5 } })
    const written = ses.sent.map((sent) => sent.Destination.ToAddresses[0]).sort()
    expect(written).toEqual(Array.from({ length: 5 }, (_, i) => `reader${i}@elsewhere.example`))
  })
})
