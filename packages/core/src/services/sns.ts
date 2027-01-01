import MessageValidator from 'sns-validator'
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts'
import { awsClientConfig } from '../utils/aws.js'
import type { Config } from '../config.js'

export interface SnsMessage {
  Type: string
  TopicArn: string
  MessageId?: string
  Message?: string
  SubscribeURL?: string
}

/** A message that must not be processed. `message` is safe to return to the caller. */
export class SnsRejectedError extends Error {}

const SNS_URL_PATTERN = /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?\//
const TOPIC_ARN_PATTERN = /^arn:aws[a-z-]*:sns:[a-z0-9-]+:(\d{12}):[A-Za-z0-9_.-]+$/

const validator = new MessageValidator()

function validateSignature(body: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    validator.validate(body, (err: Error | null) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

/**
 * Verifies SNS messages for the SES endpoints. A valid signature only proves that AWS sent the message: anyone
 * with an AWS account can create a topic and publish to this server. So the topic must also be one we expect,
 * either listed in PIGEONS_SNS_TOPIC_ARNS or, when that is unset, owned by the AWS account of our own credentials.
 */
export function createSnsVerifier(config: Config) {
  const allowedTopics = config.snsTopicArns?.length ? new Set(config.snsTopicArns) : null
  let accountId: Promise<string> | null = null
  const warned = new Set<string>()

  function ownAccountId(): Promise<string> {
    accountId ??= new STSClient(awsClientConfig(config))
      .send(new GetCallerIdentityCommand({}))
      .then((identity) => {
        if (!identity.Account) throw new Error('STS did not return an account')
        return identity.Account
      })
    // A failed lookup is retried on the next message
    accountId.catch(() => {
      accountId = null
    })
    return accountId
  }

  async function isAllowedTopic(topicArn: string): Promise<boolean> {
    if (allowedTopics) return allowedTopics.has(topicArn)
    const match = topicArn.match(TOPIC_ARN_PATTERN)
    if (!match) return false
    try {
      return match[1] === (await ownAccountId())
    } catch (err) {
      console.error(
        'Cannot check SNS topics: looking up the AWS account failed. Set PIGEONS_SNS_TOPIC_ARNS to list them.',
        err instanceof Error ? err.message : err,
      )
      return false
    }
  }

  return {
    /** Returns the message if its signature is valid and it comes from an expected topic. */
    async verify(body: unknown): Promise<SnsMessage> {
      if (typeof body !== 'object' || body === null) throw new SnsRejectedError('Invalid SNS signature')
      const message = body as Record<string, unknown>

      // The topic is checked first: it is cheap, and a message for someone else's topic then never makes the
      // server download a signing certificate. The signature check below is what proves the topic is real.
      const topicArn = typeof message.TopicArn === 'string' ? message.TopicArn : ''
      if (!(await isAllowedTopic(topicArn))) {
        // Only what looks like a topic is written down: the caller chose this text
        const shown = TOPIC_ARN_PATTERN.test(topicArn) ? topicArn : 'with a malformed name'
        if (warned.size < 50 && !warned.has(shown)) {
          warned.add(shown)
          console.warn(`Rejected an SNS message from topic ${shown}, which is not one of this server's topics.`)
        }
        throw new SnsRejectedError('SNS topic is not allowed')
      }

      try {
        await validateSignature(message)
      } catch {
        throw new SnsRejectedError('Invalid SNS signature')
      }

      // Type and TopicArn are covered by the signature. The x-amz-sns-message-type header is not.
      return message as unknown as SnsMessage
    },

    /** Confirms a subscription of one of our topics to this server. */
    async confirmSubscription(message: SnsMessage): Promise<void> {
      if (!message.SubscribeURL || !SNS_URL_PATTERN.test(message.SubscribeURL)) {
        throw new SnsRejectedError('Invalid SubscribeURL')
      }
      await fetch(message.SubscribeURL, { redirect: 'error' })
    },
  }
}
