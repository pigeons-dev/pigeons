import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
const mail = vi.hoisted(() => ({ raw: '' }))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send() {
      return { Body: { transformToByteArray: async () => new Uint8Array(Buffer.from(mail.raw)) } }
    }
  },
  GetObjectCommand: class {},
}))

import { multiConfig, singleConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'
import { processInboundEmail } from '../services/inbound.js'
import { createWebhook, fireWebhooks } from '../services/webhook-service.js'
import { createWorker } from '../workers/queue.js'
import { addTemplate } from './helpers/template.js'

type Server = Awaited<ReturnType<typeof startServer>>
let server: Server
const platform = (method: string, path: string, body?: unknown) => server.call(PLATFORM_KEY, method, path, body)

async function organization(name: string, domain?: string) {
  const { data } = await platform('POST', '/organizations', { name })
  const call = (method: string, path: string, body?: unknown) => server.call(data.apiKey, method, path, body)
  if (domain) expect((await call('POST', '/domains', { domain })).status).toBe(201)
  return { id: data.id as string, call }
}

beforeAll(async () => {
  server = await startServer(multiConfig)
  await addTemplate(server.db)
})
afterAll(() => server.close())
beforeEach(() => {
  ses.sent.length = 0
})

describe('organizations', () => {
  it('are created with an admin key and found by the caller\'s own id', async () => {
    const created = await platform('POST', '/organizations', { name: 'Acme', externalId: 'acme-1', metadata: { plan: 'x' } })
    expect(created.status).toBe(201)
    expect(created.data).toMatchObject({ name: 'Acme', externalId: 'acme-1', status: 'active' })
    expect(created.data.apiKey).toMatch(/^pgn_/)
    const found = await platform('GET', '/organizations?external_id=acme-1')
    expect(found.data.data.map((o: any) => o.id)).toEqual([created.data.id])
    expect(JSON.stringify(found.data)).not.toContain('apiKey')
    const again = await platform('POST', '/organizations', { name: 'Acme', externalId: 'acme-1' })
    expect([again.status, again.data.error.code]).toEqual([409, 'external_id_taken'])
    expect(again.data.error.message).toContain(created.data.id)
    expect((await server.call(created.data.apiKey, 'GET', '/organization')).data.id).toBe(created.data.id)
  })

  it('get another admin key from the platform key', async () => {
    const org = await organization('Recovery')
    const { status, data } = await platform('POST', `/organizations/${org.id}/api-keys`, { name: 'Recovered' })
    expect(status).toBe(201)
    expect((await server.call(data.key, 'GET', '/organization')).data.id).toBe(org.id)
  })

  it('stop at once when suspended, including queued email, and carry on afterwards', async () => {
    const org = await organization('Pausable', 'pausable.example')
    expect((await org.call('POST', '/emails', { from: 'a@pausable.example', to: 'b@example.com', subject: 'S', text: 'T' })).status).toBe(201)
    await platform('PATCH', `/organizations/${org.id}`, { status: 'suspended' })
    const refused = await org.call('GET', '/agents')
    expect([refused.status, refused.data.error.code]).toEqual([403, 'organization_suspended'])

    const worker = createWorker(server.db, multiConfig)
    worker.start()
    // Another organization's email, accepted later, goes out. The worker has passed the first one by then
    const other = await organization('Going', 'going.example')
    await other.call('POST', '/emails', { from: 'a@going.example', to: 'b@example.com', subject: 'S', text: 'T' })
    await until(() => expect(ses.sent.length).toBeGreaterThan(0))
    expect(ses.sent.map((sent) => sent.FromEmailAddress)).toEqual(['a@going.example'])
    await platform('PATCH', `/organizations/${org.id}`, { status: 'active' })
    await until(() => expect(ses.sent.map((sent) => sent.FromEmailAddress)).toEqual(['a@going.example', 'a@pausable.example']))
    await worker.stop()
  })

  it('cannot be managed with an organization key', async () => {
    const org = await organization('Curious')
    for (const [method, path] of [['GET', '/organizations'], ['POST', '/organizations'], ['PATCH', `/organizations/${org.id}`]]) {
      const reply = await org.call(method, path, method === 'GET' ? undefined : { name: 'x' })
      expect([reply.status, reply.data.error.code]).toEqual([403, 'platform_key_required'])
    }
  })

  it('keep the Default organization', async () => {
    expect((await platform('DELETE', '/organizations/org_default?confirm=org_default')).status).toBe(400)
  })
})

describe('the platform key', () => {
  it.each(['/agents', '/inboxes', '/emails', '/contacts', '/domains', '/api-keys', '/webhooks', '/organization', '/stats'])(
    'cannot read %s',
    async (path) => {
      const reply = await platform('GET', path)
      expect([reply.status, reply.data.error.code]).toEqual([403, 'admin_key_required'])
    },
  )

  it('is only known to a server that sets one', async () => {
    const single = await startServer(singleConfig)
    expect((await single.call(PLATFORM_KEY, 'GET', '/organizations')).status).toBe(401)
    const reply = await single.call(single.defaultKey, 'GET', '/organizations')
    expect([reply.status, reply.data.error.code]).toEqual([403, 'platform_key_required'])
    single.close()
  })
})

describe('domains', () => {
  it('belong to one organization, together with everything above and below them', async () => {
    const holder = await organization('Holder', 'mail.holder.example')
    const other = await organization('Other')
    for (const domain of ['mail.holder.example', 'MAIL.holder.example', 'holder.example', 'deep.mail.holder.example']) {
      const reply = await other.call('POST', '/domains', { domain })
      expect([reply.status, reply.data.error.code], domain).toEqual([409, 'domain_taken'])
    }
    expect((await holder.call('POST', '/domains', { domain: 'holder.example' })).status).toBe(201)
    expect((await other.call('POST', '/domains', { domain: 'notholder.example' })).status).toBe(201)
  })

  it('cannot be claimed when they already work in the server\'s AWS account', async () => {
    ses.identities.add('verified-elsewhere.example')
    const org = await organization('Claimer')
    for (const domain of ['verified-elsewhere.example', 'sub.verified-elsewhere.example', 'operator.example', 'mail.operator.example']) {
      const reply = await org.call('POST', '/domains', { domain })
      expect([reply.status, reply.data.error.code], domain).toEqual([409, 'domain_taken'])
    }
  })

  it('are required for a mailbox and for a sender', async () => {
    const victim = await organization('Victim', 'victim.example')
    const org = await organization('Sender', 'sender.example')
    const attempts: Array<[string, unknown]> = [
      ['/agents', { handle: 'spoof', email: 'ceo@victim.example' }],
      ['/inboxes', { name: 'Spoof', emailAddress: 'ceo@victim.example' }],
      ['/emails', { from: 'ceo@victim.example', to: 'x@example.com', subject: 'S', text: 'T' }],
      ['/emails/batch', [{ from: 'ceo@sub.victim.example', to: 'x@example.com', subject: 'S', text: 'T' }]],
      ['/campaigns', { name: 'C', templateId: 'basic', subject: 'S', fromEmail: 'ceo@victim.example' }],
      ['/emails', { from: 'x@unregistered.example', to: 'x@example.com', subject: 'S', text: 'T' }],
    ]
    for (const [path, body] of attempts) {
      const reply = await org.call('POST', path, body)
      expect([reply.status, reply.data.error.code], path).toEqual([422, 'domain_not_registered'])
    }
    // the server's own sender is the operator's
    const unnamed = await org.call('POST', '/emails', { to: 'x@example.com', subject: 'S', text: 'T' })
    expect([unnamed.status, unnamed.data.error.code]).toEqual([422, 'sender_required'])
    expect((await org.call('POST', '/emails', { from: 'x@mail.sender.example', to: 'x@example.com', subject: 'S', text: 'T' })).status).toBe(201)
    expect((await victim.call('POST', '/agents', { handle: 'ceo', email: 'ceo@victim.example' })).status).toBe(201)
  })

  it('stop sending once removed, for queued email too', async () => {
    const org = await organization('Leaver', 'leaver.example')
    await org.call('POST', '/agents', { handle: 'bot', email: 'bot@leaver.example' })
    const queued = await org.call('POST', '/emails', { from: 'a@leaver.example', to: 'late@example.com', subject: 'S', text: 'T' })
    expect((await platform('DELETE', `/organizations/${org.id}/domains/leaver.example`)).status).toBe(200)
    expect(ses.identities.has('leaver.example')).toBe(false)
    const send = await org.call('POST', '/agents/bot/messages', { to: 'x@example.com', subject: 'S', text: 'T' })
    expect(send.data.error.code).toBe('domain_not_registered')

    const worker = createWorker(server.db, multiConfig)
    worker.start()
    await until(async () => expect((await org.call('GET', `/emails/${queued.data.id}`)).data.status).toBe('failed'))
    await worker.stop()
    expect(ses.sent.filter((sent) => sent.Destination.ToAddresses.includes('late@example.com'))).toHaveLength(0)
  })

  it('give new agents their address and email its sender, once set as defaults', async () => {
    const org = await organization('Defaults', 'defaults.example')
    expect((await org.call('PATCH', '/organization', { defaultDomain: 'victim.example' })).status).toBe(422)
    expect((await org.call('PATCH', '/organization', { fromEmail: 'x@victim.example' })).status).toBe(422)
    const set = await org.call('PATCH', '/organization', { defaultDomain: 'defaults.example', fromEmail: 'hi@defaults.example' })
    expect(set.data).toMatchObject({ defaultDomain: 'defaults.example', fromEmail: 'hi@defaults.example' })
    expect((await org.call('POST', '/agents', { handle: 'nova' })).data.email.address).toBe('nova@defaults.example')
    expect((await org.call('POST', '/agents', { handle: 'mute', email: null })).data.email).toBeNull()
    expect((await org.call('POST', '/emails', { to: 'x@example.com', subject: 'S', text: 'T' })).data.from).toBe('hi@defaults.example')
  })

  it('must give a sequence a sender before it starts', async () => {
    const org = await organization('Dripper', 'dripper.example')
    await addTemplate(server.db, org.id)
    const { data } = await org.call('POST', '/sequences', { name: 'S', steps: [{ type: 'email', templateId: 'basic', subject: 'Hi' }] })
    const refused = await org.call('POST', `/sequences/${data.id}/activate`)
    expect([refused.status, refused.data.error.code]).toEqual([422, 'sender_required'])
    await org.call('PATCH', '/organization', { fromEmail: 'drip@dripper.example' })
    expect((await org.call('POST', `/sequences/${data.id}/activate`)).status).toBe(200)

    const { data: contact } = await org.call('POST', '/contacts', { email: 'reader@example.com' })
    await org.call('POST', `/sequences/${data.id}/enroll`, { contactId: contact.id })
    const worker = createWorker(server.db, multiConfig)
    worker.start()
    await until(() => expect(ses.sent.map((sent) => sent.FromEmailAddress)).toContain('drip@dripper.example'))
    await worker.stop()
  })

  it('are not checked when the server has one organization', async () => {
    const single = await startServer(singleConfig)
    const call = (method: string, path: string, body?: unknown) => single.call(single.defaultKey, method, path, body)
    expect((await call('POST', '/agents', { handle: 'any', email: 'any@anything.example' })).status).toBe(201)
    expect((await call('POST', '/emails', { to: 'x@example.com', subject: 'S', text: 'T' })).data.from).toBe('hello@operator.example')
    single.close()
  })
})

describe('events that arrive without a key', () => {
  const inbound = (to: string, id = Math.random().toString(36)) => {
    mail.raw = `From: Person <person@example.com>\r\nTo: ${to}\r\nSubject: Hello\r\nMessage-ID: <${id}@example.com>\r\n\r\nHi\r\n`
    const pass = { status: 'PASS' }
    return processInboundEmail(server.db, multiConfig, {
      notificationType: 'Received',
      mail: { messageId: id, source: 'person@example.com', destination: [to], commonHeaders: {} as any, headers: [] },
      receipt: {
        action: { type: 'S3', bucketName: 'inbound', objectKey: `inbound/${id}` },
        spamVerdict: pass, virusVerdict: pass, spfVerdict: pass, dkimVerdict: pass, dmarcVerdict: pass, processingTimeMillis: 1,
      },
    })
  }

  it('store inbound mail in the organization that owns the address', async () => {
    const org = await organization('Receiver', 'receiver.example')
    await org.call('POST', '/agents', { handle: 'desk', email: 'desk@receiver.example' })
    expect(await inbound('desk@receiver.example')).toMatchObject({ organizationId: org.id })
    expect((await org.call('GET', '/agents/desk/messages')).data.data).toHaveLength(1)
  })

  it('never give one organization\'s mail to another\'s catch-all', async () => {
    const greedy = await organization('Greedy', 'greedy.example')
    const box = await greedy.call('POST', '/inboxes', { name: 'All', emailAddress: 'all@greedy.example' })
    await greedy.call('POST', `/inboxes/${box.data.id}/catch-all`)
    const quiet = await organization('Quiet', 'quiet.example')

    expect(await inbound('anyone@greedy.example')).toMatchObject({ organizationId: greedy.id })
    expect(await inbound('anyone@quiet.example')).toBeNull()
    expect(await inbound('anyone@nobody.example')).toBeNull()

    const own = await quiet.call('POST', '/inboxes', { name: 'All', emailAddress: 'all@quiet.example' })
    await quiet.call('POST', `/inboxes/${own.data.id}/catch-all`)
    expect(await inbound('anyone@quiet.example')).toMatchObject({ organizationId: quiet.id })
    // turning one on leaves the other's alone
    expect(await inbound('someone@greedy.example')).toMatchObject({ organizationId: greedy.id })
  })

  it('still store mail for a paused agent', async () => {
    const org = await organization('Resting', 'resting.example')
    await org.call('POST', '/agents', { handle: 'nap', email: 'nap@resting.example' })
    await org.call('PATCH', '/agents/nap', { status: 'paused' })
    expect(await inbound('nap@resting.example')).toMatchObject({ organizationId: org.id })
  })

  it('only call the webhooks of the organization they happened in', async () => {
    const [one, two] = [await organization('One'), await organization('Two')]
    const mine = await createWebhook(server.db, one.id, { url: 'https://one.example/h', events: ['email.sent'] })
    const theirs = await createWebhook(server.db, two.id, { url: 'https://two.example/h', events: ['email.sent'] })
    await fireWebhooks(server.db, one.id, 'email.sent', { x: 1 })
    const deliveries = await server.db.select().from(schema.webhookDeliveries)
    expect(deliveries.filter((d) => d.webhookId === mine.id)).toHaveLength(1)
    expect(deliveries.filter((d) => d.webhookId === theirs.id)).toHaveLength(0)
  })
})

describe('rate limits', () => {
  it('count all keys of an organization together, so more keys do not mean more requests', async () => {
    const { rateLimit } = await import('../middleware/rate-limit.js')
    const limit = rateLimit({ max: 2, organizationMax: 5 })
    const ask = (id: string, organizationId: string) => {
      let error: unknown
      limit({ apiKey: { id, organizationId } } as any, { setHeader() {} } as any, (err) => (error = err))
      return !error
    }
    expect([1, 2, 3].map(() => ask('k1', 'a'))).toEqual([true, true, false])
    expect([ask('k2', 'a'), ask('k2', 'a'), ask('k3', 'a')]).toEqual([true, true, false])
    expect(ask('k9', 'b')).toBe(true)
  })
})
