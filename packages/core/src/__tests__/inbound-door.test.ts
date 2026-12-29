import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

// Where mail comes in: what SNS hands over, which mail is dropped, and what is never fetched from storage.

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))
const s3 = vi.hoisted(() => ({ asked: [] as string[], raw: '', length: undefined as number | undefined, bytes: undefined as Uint8Array | undefined, empty: false }))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send({ input }: { input: { Bucket: string; Key: string } }) {
      s3.asked.push(`${input.Bucket}/${input.Key}`)
      if (s3.empty) return {}
      return { ContentLength: s3.length, Body: { transformToByteArray: async () => s3.bytes ?? new TextEncoder().encode(s3.raw) } }
    }
  },
  GetObjectCommand: class {
    constructor(public input: unknown) {}
  },
}))
const sns = vi.hoisted(() => ({ confirmed: [] as unknown[], refuse: false }))
vi.mock('../services/sns.js', () => {
  class SnsRejectedError extends Error {}
  return {
    SnsRejectedError,
    createSnsVerifier: () => ({
      verify: async (body: unknown) => {
        if (sns.refuse) throw new SnsRejectedError('Not from a topic of this server')
        return body
      },
      confirmSubscription: async (message: unknown) => void sns.confirmed.push(message),
    }),
  }
})

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import * as schema from '../db/schema.js'

let server: Awaited<ReturnType<typeof startServer>>
let inboxId: string
let count = 0
const pass = { status: 'PASS' }

/** Hands the server a notification of SES, as SNS does. */
async function post(body: unknown) {
  const res = await fetch(`${server.url}/v1/internal/ses/inbound`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) })
  return { status: res.status, data: (await res.json()) as any }
}
const arrive = ({ receipt = {}, action = {}, to = 'door@example.com', id = `in-${++count}` } = {}) =>
  post({
    Type: 'Notification',
    Message: JSON.stringify({
      notificationType: 'Received',
      mail: { messageId: id, source: 'ana@partner.example', destination: [to], commonHeaders: {}, headers: [] },
      receipt: { action: { type: 'S3', bucketName: 'mail', objectKey: `inbound/${id}`, ...action }, spamVerdict: pass, virusVerdict: pass, spfVerdict: pass, dkimVerdict: pass, dmarcVerdict: pass, ...receipt },
    }),
  })
const stored = async () => (await server.db.select().from(schema.inboxMessages)).length

beforeAll(async () => {
  server = await startServer({ ...singleConfig, inboundS3Bucket: 'mail' })
  const { data } = await server.call(server.defaultKey, 'POST', '/agents', { handle: 'door', email: 'door@example.com' })
  inboxId = data.email.inboxId
})
afterAll(() => server.close())
beforeEach(() => {
  s3.asked.length = 0
  Object.assign(s3, { raw: 'From: ana@partner.example\r\nTo: door@example.com\r\nSubject: Hi\r\n\r\nHello\r\n', length: undefined, bytes: undefined, empty: false })
  sns.confirmed.length = 0
  sns.refuse = false
})

describe('what SNS sends', () => {
  it('is stored when it is mail for an inbox, once, however often it comes', async () => {
    const before = await stored()
    expect((await arrive({ id: 'same' })).data).toMatchObject({ processed: true, inboxId })
    expect((await arrive({ id: 'same' })).data).toMatchObject({ processed: true, duplicate: true })
    expect(await stored()).toBe(before + 1)
  })

  it('is confirmed when it is a new subscription, and answered when it is something else', async () => {
    const subscription = { Type: 'SubscriptionConfirmation', TopicArn: 'arn:aws:sns:us-east-1:111122223333:t', SubscribeURL: 'https://sns.example/confirm' }
    expect(await post(subscription)).toEqual({ status: 200, data: { confirmed: true } })
    expect(sns.confirmed).toEqual([subscription])
    expect((await post({ Type: 'UnsubscribeConfirmation' })).data).toEqual({ processed: false, reason: 'unhandled_message_type' })
    expect((await post({ Type: 'Notification', Message: '{"notificationType":"AmazonSnsSubscriptionSucceeded"}' })).data).toEqual({ processed: false, reason: 'unhandled_message_type' })
  })

  it('is refused when it does not come from a topic of this server, and nothing is confirmed or fetched', async () => {
    sns.refuse = true
    expect((await arrive()).status).toBe(403)
    expect((await post({ Type: 'SubscriptionConfirmation' })).status).toBe(403)
    expect([s3.asked, sns.confirmed]).toEqual([[], []])
  })
})

describe('mail that is dropped', () => {
  it.each<[string, Parameters<typeof arrive>[0]]>([
    ['spam', { receipt: { spamVerdict: { status: 'FAIL' } } }],
    ['a virus', { receipt: { virusVerdict: { status: 'FAIL' } } }],
    ['a forged sender whose domain asks to reject it', { receipt: { dmarcVerdict: { status: 'FAIL' }, dmarcPolicy: 'reject' } }],
  ])('%s, without even fetching it', async (_what, mail) => {
    const before = await stored()
    expect((await arrive(mail)).data).toEqual({ processed: false, reason: 'no_matching_inbox' })
    expect([await stored(), s3.asked]).toEqual([before, []])
  })

  it('mail for nobody here, and for an inbox that is paused', async () => {
    const before = await stored()
    expect((await arrive({ to: 'nobody@example.com' })).data).toEqual({ processed: false, reason: 'no_matching_inbox' })
    await server.call(server.defaultKey, 'POST', `/inboxes/${inboxId}/pause`, {})
    expect((await arrive()).data).toEqual({ processed: false, reason: 'no_matching_inbox' })
    await server.call(server.defaultKey, 'POST', `/inboxes/${inboxId}/resume`, {})
    expect(await stored()).toBe(before)
    expect((await arrive()).data.processed).toBe(true)
  })

  it('mail that is too large, by what storage says or by what it hands over, so that SNS does not send it again', async () => {
    const before = await stored()
    s3.length = 31 * 1024 * 1024
    expect(await arrive()).toEqual({ status: 200, data: { processed: false, reason: 'no_matching_inbox' } })
    s3.length = undefined
    s3.bytes = new Uint8Array(31 * 1024 * 1024)
    expect(await arrive()).toEqual({ status: 200, data: { processed: false, reason: 'no_matching_inbox' } })
    expect(await stored()).toBe(before)
  })
})

describe('storage', () => {
  it('is never asked for another bucket, or for a file outside the folder of mail', async () => {
    for (const action of [{ bucketName: 'someone-elses' }, { objectKey: '../secrets/key' }, { objectKey: 'inbound/../../x' }, { objectKey: 'inbound\\..\\x' }, { objectKey: '/etc/passwd' }, { objectKey: '..' }]) {
      expect([action, (await arrive({ action })).status]).toEqual([action, 500])
    }
    expect(s3.asked).toEqual([])
  })

  it('is asked again later when it has nothing yet: the answer is an error, so SNS repeats the notification', async () => {
    s3.empty = true
    expect((await arrive({ id: 'late' })).status).toBe(500)
    s3.empty = false
    expect((await arrive({ id: 'late' })).data.processed).toBe(true)
  })

  it('is asked under the configured folder when the notification names no file', async () => {
    await arrive({ id: 'plain', action: { bucketName: undefined, objectKey: undefined } as never })
    expect(s3.asked).toEqual(['mail/inbound/plain'])
  })
})

describe('what is kept of a message', () => {
  it('says how to leave the list it came from', async () => {
    s3.raw = 'From: ana@partner.example\r\nTo: door@example.com\r\nSubject: News\r\nList-Id: News <news.partner.example>\r\nList-Unsubscribe: <https://partner.example/u/1>,\r\n <mailto:leave@partner.example>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHello\r\n'
    const { data } = await arrive()
    const { data: message } = await server.call(server.defaultKey, 'GET', `/inboxes/${inboxId}/messages/${data.messageId}`)
    expect(message).toMatchObject({ automatic: true, headers: { 'list-id': 'News <news.partner.example>', 'list-unsubscribe': '<https://partner.example/u/1>, <mailto:leave@partner.example>', 'list-unsubscribe-post': 'List-Unsubscribe=One-Click' } })
  })

  it('is bounded, however many headers it has', async () => {
    s3.raw = `${Array.from({ length: 600 }, (_, i) => `X-H${i}: v`).join('\r\n')}\r\nFrom: ana@partner.example\r\nTo: door@example.com\r\nSubject: Many\r\n\r\nHello\r\n`
    const { data } = await arrive()
    const { data: message } = await server.call(server.defaultKey, 'GET', `/inboxes/${inboxId}/messages/${data.messageId}`)
    expect(Object.keys(message.headers).length).toBeLessThanOrEqual(200)
    expect(message.subject).toBe('Many')
  })
})
