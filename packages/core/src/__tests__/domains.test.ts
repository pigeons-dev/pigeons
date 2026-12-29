import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))

import { multiConfig, singleConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import * as schema from '../db/schema.js'

// Who may use a domain, and when it counts as theirs. An organization's own verified domains do not count as outside,
// so a domain that is called verified without proof is a way around the daily limit.

type Server = Awaited<ReturnType<typeof startServer>>
let one: Server
let many: Server
let acme: { id: string; key: string }
const code = (reply: { status: number; data: any }) => [reply.status, reply.data.error?.code]

beforeAll(async () => {
  one = await startServer(singleConfig)
  many = await startServer(multiConfig)
  const { data } = await many.call(PLATFORM_KEY, 'POST', '/organizations', { name: 'Acme' })
  acme = { id: data.id, key: data.apiKey }
})
afterAll(() => {
  one.close()
  many.close()
})
beforeEach(() => {
  ses.sent.length = 0
  ses.dkim = {}
  ses.identities.clear()
})

describe('a domain', () => {
  it.each(['NOT_STARTED', 'PENDING', 'FAILED', 'TEMPORARY_FAILURE'])('is not verified while SES says %s, though SES would already sign its mail', async (Status) => {
    const domain = `${Status.toLowerCase().replace('_', '-')}.example`
    // SES switches signing on when an identity is made, long before anybody has proved that the domain is theirs
    ses.dkim[domain] = { SigningEnabled: true, Status }
    const { data } = await one.call(one.defaultKey, 'POST', '/domains', { domain })
    const checked = await one.call(one.defaultKey, 'GET', `/domains/${data.id}/verify`)
    expect(checked.data.verificationStatus).toBe('pending')
    expect(checked.data.records.filter((record: any) => record.purpose === 'dkim').every((record: any) => record.status === 'pending')).toBe(true)

    ses.dkim[domain] = { SigningEnabled: true, Status: 'SUCCESS' }
    expect((await one.call(one.defaultKey, 'GET', `/domains/${data.id}/verify`)).data.verificationStatus).toBe('verified')
  })

  it('that somebody else owns does not get a new organization around its daily limit', async () => {
    ses.dkim['big-mail.example'] = { SigningEnabled: true, Status: 'PENDING' }
    const { data } = await many.call(acme.key, 'POST', '/domains', { domain: 'big-mail.example' })
    await many.call(acme.key, 'GET', `/domains/${data.id}/verify`)
    const status = (await many.call(acme.key, 'GET', '/organization/sending')).data
    const { suppressedAmong: _unused, ...sending } = await import('../services/sending.js')
    await sending.admit(many.db, acme.id, ['somebody@big-mail.example'], { count: true })
    const after = (await many.call(acme.key, 'GET', '/organization/sending')).data
    expect(after.today.outsideRecipients - status.today.outsideRecipients).toBe(1)
  })

  it('can have a name of one letter, and cannot be something that is not a name', async () => {
    for (const domain of ['x.example', 'mail.x.example', 'a-b.example', 'EXAMPLE.org', 'xn--bcher-kva.example', 'name.xn--p1ai']) {
      expect([domain, (await one.call(one.defaultKey, 'POST', '/domains', { domain })).status]).toEqual([domain, 201])
    }
    for (const domain of ['example', '-a.example', 'a-.example', 'a..example', '.example', 'a.example.', 'a b.example', 'a@b.example', 'https://a.example', 'a.1', `${'a'.repeat(64)}.example`, `${'a.'.repeat(130)}example`, 'a.example\n']) {
      expect([domain, (await one.call(one.defaultKey, 'POST', '/domains', { domain })).status]).toEqual([domain, 400])
    }
  })

  it('that SES already has is taken over on a server of one operator', async () => {
    ses.identities.add('already.example')
    const { status, data } = await one.call(one.defaultKey, 'POST', '/domains', { domain: 'already.example' })
    expect(status).toBe(201)
    expect(data.records.some((record: any) => record.name === 'a._domainkey.already.example')).toBe(true)
    expect(code(await one.call(one.defaultKey, 'POST', '/domains', { domain: 'Already.example' }))[0]).toBe(409)
  })

  it('that SES already has is refused to an organization on a shared server, which cannot have made it', async () => {
    ses.identities.add('operators-own.example')
    for (const domain of ['operators-own.example', 'sub.operators-own.example', 'operator.example']) {
      expect([domain, ...code(await many.call(acme.key, 'POST', '/domains', { domain }))]).toEqual([domain, 409, 'domain_taken'])
    }
    expect(await many.db.select().from(schema.domains).where(eq(schema.domains.domain, 'operators-own.example'))).toEqual([])
  })

  it('is gone from SES too when it is deleted, and also when SES does not know it any more', async () => {
    for (const forgotten of [false, true]) {
      const { data } = await one.call(one.defaultKey, 'POST', '/domains', { domain: `leaving-${forgotten}.example` })
      if (forgotten) ses.identities.clear()
      expect((await one.call(one.defaultKey, 'DELETE', `/domains/${data.id}`)).data).toEqual({ id: data.id, deleted: true })
      expect(ses.identities.has(`leaving-${forgotten}.example`)).toBe(false)
      expect((await one.call(one.defaultKey, 'GET', `/domains/${data.id}/verify`)).status).toBe(404)
    }
  })
})
