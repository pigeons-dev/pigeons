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

  const emailHeaders = params.headers
    ? Object.entries(params.headers)
        .filter(([name]) => !blocked(name.trim()))
        .filter(([name, value]) => !/[\r\n]/.test(name) && !/[\r\n]/.test(value))
        .map(([Name, Value]) => ({ Name, Value }))
    : undefined

  const configSet = params.configurationSet ?? config.configurationSet

  const command = new SendEmailCommand({
    FromEmailAddress: params.from,
    Destination: destination,
    Content: content,
    ...(configSet ? { ConfigurationSetName: configSet } : {}),
    ...(emailHeaders ? { Headers: emailHeaders } : {}),
  })

  const response = await ses.send(command)

  if (!response.MessageId) {
    throw new Error('SES did not return a MessageId')
  }

  return { messageId: response.MessageId }
}
