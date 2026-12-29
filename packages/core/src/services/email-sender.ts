import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2'
import { awsClientConfig } from '../utils/aws.js'
import type { Config } from '../config.js'

let client: SESv2Client | null = null

function getClient(config: Config): SESv2Client {
  if (!client) {
    client = new SESv2Client(awsClientConfig(config))
  }
  return client
}

/** Headers that must not be overridden via the user-supplied headers field. */
const BLOCKED_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'reply-to',
  'return-path',
  'content-type',
  'mime-version',
  // SES writes these itself and refuses a message that brings them
  'message-id',
  'date',
  'content-disposition',
  'content-transfer-encoding',
  'dkim-signature',
  'received',
  'x-ses-configuration-set',
  'x-ses-message-tags',
  'x-ses-source-arn',
  'x-ses-from-arn',
  'feedback-id',
  // SES sends these as they are. It checks Sender only against everything verified in the AWS account, which on a
  // server with several organizations includes the domains of the others
  'sender',
])

/** Resent-From and its kin name a sender as well, and no API call has a reason to set them. */
const blocked = (name: string) => BLOCKED_HEADERS.has(name.toLowerCase()) || name.toLowerCase().startsWith('resent-')

/** What SES takes in one message, and in one header. It refuses the whole message over one that does not fit */
export const MAX_HEADERS = 15
export const fitsHeader = (name: string, value: string) => /^[!-9;-~]{1,126}$/.test(name) && /^[ -~]{1,995}$/.test(value) && name.length + value.length <= 996

/**
 * The Message-ID a message of ours has at its recipients. SES gives it one of its own, and answers name that one.
 */
export const wireMessageId = (sesMessageId: string, region: string) => `<${sesMessageId}@${region === 'us-east-1' ? 'email' : region}.amazonses.com>`

interface SendParams {
  from: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  html?: string
  text?: string
  headers?: Record<string, string>
  /** Files to send along. SES builds the message, so the From line stays the one it checked */
  attachments?: Array<{ filename: string; contentType: string; content: Buffer }>
}

export interface SendResult {
  messageId: string
}

export async function sendEmail(
  config: Config,
  params: SendParams & { configurationSet?: string },
): Promise<SendResult> {
  const ses = getClient(config)

  const destination: Record<string, string[]> = { ToAddresses: params.to }
  if (params.cc?.length) destination.CcAddresses = params.cc
  if (params.bcc?.length) destination.BccAddresses = params.bcc

  const content: Record<string, any> = {
    Simple: {
      Subject: { Data: params.subject, Charset: 'UTF-8' },
      Body: {},
    },
  }

  if (params.html) {
    content.Simple.Body.Html = { Data: params.html, Charset: 'UTF-8' }
  }
  if (params.text) {
    content.Simple.Body.Text = { Data: params.text, Charset: 'UTF-8' }
  }
  if (params.attachments?.length) {
    content.Simple.Attachments = params.attachments.map((file) => ({
      FileName: file.filename,
      ContentType: file.contentType,
      ContentDisposition: 'ATTACHMENT',
      ContentTransferEncoding: 'BASE64',
      RawContent: file.content,
    }))
  }

  // They belong to the message. SES says nothing about headers that stand beside it, and leaves them out
  const headers = Object.entries(params.headers ?? {}).filter(([name, value]) => !blocked(name.trim()) && fitsHeader(name, value)).slice(0, MAX_HEADERS)
  if (headers.length > 0) content.Simple.Headers = headers.map(([Name, Value]) => ({ Name, Value }))

  const configSet = params.configurationSet ?? config.configurationSet

  const command = new SendEmailCommand({
    FromEmailAddress: params.from,
    Destination: destination,
    Content: content,
    ...(configSet ? { ConfigurationSetName: configSet } : {}),
  })

  const response = await ses.send(command)

  if (!response.MessageId) {
    throw new Error('SES did not return a MessageId')
  }

  return { messageId: response.MessageId }
}
