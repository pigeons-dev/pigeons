import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Config } from '../config.js'

const sts = vi.hoisted(() => ({ account: '123456789012' as string | null, calls: 0 }))
const signature = vi.hoisted(() => ({ valid: true }))

vi.mock('sns-validator', () => ({
  default: class {
    validate(_msg: unknown, cb: (err: Error | null) => void) {
      cb(signature.valid ? null : new Error('bad signature'))
    }
  },
}))

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: class {
    async send() {
      sts.calls++
      if (sts.account === null) throw new Error('STS unavailable')
      return { Account: sts.account }
    }
  },
  GetCallerIdentityCommand: class {},
}))

const { createSnsVerifier } = await import('../services/sns.js')

const OWN_TOPIC = 'arn:aws:sns:us-east-1:123456789012:pigeons-events'
const FOREIGN_TOPIC = 'arn:aws:sns:us-east-1:999999999999:attacker-topic'

const baseConfig = {
  aws: { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' },
} as Config

function notification(topicArn: string) {
  return { Type: 'Notification', TopicArn: topicArn, MessageId: 'm-1', Message: '{}' }
}

beforeEach(() => {
  sts.account = '123456789012'
  sts.calls = 0
  signature.valid = true
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createSnsVerifier', () => {
  it('rejects a message with an invalid signature', async () => {
    signature.valid = false
    const sns = createSnsVerifier(baseConfig)
    await expect(sns.verify(notification(OWN_TOPIC))).rejects.toThrow('Invalid SNS signature')
  })

  it('accepts a topic in the same AWS account and looks the account up once', async () => {
    const sns = createSnsVerifier(baseConfig)
    await expect(sns.verify(notification(OWN_TOPIC))).resolves.toMatchObject({ TopicArn: OWN_TOPIC })
    await sns.verify(notification(OWN_TOPIC))
    expect(sts.calls).toBe(1)
  })

  it('rejects a validly signed message from another account', async () => {
    const sns = createSnsVerifier(baseConfig)
    await expect(sns.verify(notification(FOREIGN_TOPIC))).rejects.toThrow('SNS topic is not allowed')
  })

  it('rejects a missing or malformed topic', async () => {
    const sns = createSnsVerifier(baseConfig)
    await expect(sns.verify({ Type: 'Notification', Message: '{}' })).rejects.toThrow('SNS topic is not allowed')
    await expect(sns.verify(notification('not-an-arn'))).rejects.toThrow('SNS topic is not allowed')
  })

  it('rejects everything when the account lookup fails, then recovers', async () => {
    sts.account = null
    const sns = createSnsVerifier(baseConfig)
    await expect(sns.verify(notification(OWN_TOPIC))).rejects.toThrow('SNS topic is not allowed')
    sts.account = '123456789012'
    await expect(sns.verify(notification(OWN_TOPIC))).resolves.toBeDefined()
  })

  it('uses only the listed topics when PIGEONS_SNS_TOPIC_ARNS is set', async () => {
    const other = 'arn:aws:sns:us-east-1:123456789012:some-other-topic'
    const sns = createSnsVerifier({ ...baseConfig, snsTopicArns: [OWN_TOPIC] })
    await expect(sns.verify(notification(OWN_TOPIC))).resolves.toBeDefined()
    await expect(sns.verify(notification(other))).rejects.toThrow('SNS topic is not allowed')
    expect(sts.calls).toBe(0)
  })

  it('does not confirm a subscription for a topic that is not allowed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
    const sns = createSnsVerifier(baseConfig)
    await expect(
      sns.verify({
        Type: 'SubscriptionConfirmation',
        TopicArn: FOREIGN_TOPIC,
        SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
      }),
    ).rejects.toThrow('SNS topic is not allowed')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('confirms a subscription only at an SNS URL, without following redirects', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
    const sns = createSnsVerifier(baseConfig)
    const url = 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription'

    await sns.confirmSubscription({ Type: 'SubscriptionConfirmation', TopicArn: OWN_TOPIC, SubscribeURL: url })
    expect(fetchSpy).toHaveBeenCalledWith(url, { redirect: 'error' })

    await expect(
      sns.confirmSubscription({
        Type: 'SubscriptionConfirmation',
        TopicArn: OWN_TOPIC,
        SubscribeURL: 'https://sns.us-east-1.amazonaws.com.example.org/confirm',
      }),
    ).rejects.toThrow('Invalid SubscribeURL')
  })
})
