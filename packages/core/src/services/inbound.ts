import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { eq } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, agents, inboxes, inboxMessages, type MessageAuthentication } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { isMultiTenant, organizationForAddress } from './domain-policy.js'
import { isAutomatic, warningsFor } from './message-checks.js'
import { judgeInbound, verification } from './policy.js'
import { generateId } from '../utils/id.js'
import { resolveThread, incrementThreadCount } from './threading.js'
import { extractTextReply, extractHtmlReply } from './reply-extractor.js'
import type { DB } from '../db/index.js'
import { awsClientConfig } from '../utils/aws.js'
import type { Config } from '../config.js'

export interface SesNotification {
  notificationType: string
  mail: {
    messageId: string
    source: string
    destination: string[]
    commonHeaders: {
      from: string[]
      to: string[]
      cc?: string[]
      subject: string
      messageId: string
      date: string
    }
    headers: Array<{ name: string; value: string }>
  }
  receipt: {
    action: { type: string; bucketName: string; objectKey: string }
    spamVerdict: { status: string }
    virusVerdict: { status: string }
    spfVerdict: { status: string }
    dkimVerdict: { status: string }
    dmarcVerdict: { status: string }
    /** Only present when DMARC failed. SES sends it as a string or as { status } */
    dmarcPolicy?: string | { status: string }
    processingTimeMillis: number
  }
}

let s3Client: S3Client | null = null

function getS3Client(config: Config): S3Client {
  if (!s3Client) {
    s3Client = new S3Client(awsClientConfig(config))
  }
  return s3Client
}

/** Each one is looked up. Honest mail names the messages of its conversation, newest last */
const MAX_REFERENCES = 100

export async function processInboundEmail(
  db: DB,
  config: Config,
  notification: SesNotification,
): Promise<{ organizationId: string; agentId: string | null; messageId: string; inboxId: string; threadId: string | null; blocked: boolean; duplicate?: boolean } | null> {
  const { mail, receipt } = notification

  if (receipt.spamVerdict?.status === 'FAIL') return null
  if (receipt.virusVerdict?.status === 'FAIL') return null

  // The sender's domain asks receivers to reject mail that fails DMARC, which is how spoofed senders are caught
  const dmarcPolicy =
    typeof receipt.dmarcPolicy === 'string' ? receipt.dmarcPolicy : receipt.dmarcPolicy?.status
  if (receipt.dmarcVerdict?.status === 'FAIL' && dmarcPolicy?.toLowerCase() === 'reject') return null

  const authentication: MessageAuthentication = {
    spf: receipt.spfVerdict?.status,
    dkim: receipt.dkimVerdict?.status,
    dmarc: receipt.dmarcVerdict?.status,
    dmarcPolicy: dmarcPolicy?.toLowerCase(),
    spam: receipt.spamVerdict?.status,
    virus: receipt.virusVerdict?.status,
  }

  const s3 = getS3Client(config)

  const configBucket = config.inboundS3Bucket
  const bucket = receipt.action.bucketName ?? configBucket
  if (!bucket) throw new Error('Cannot determine S3 bucket for inbound email')

  if (configBucket && bucket !== configBucket) {
    throw new Error(`Unexpected S3 bucket '${bucket}', expected '${configBucket}'`)
  }

  const key = receipt.action.objectKey ?? `${config.inboundS3KeyPrefix ?? 'inbound/'}${mail.messageId}`

  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(key) || key.startsWith('/')) {
    throw new Error(`Invalid S3 key: ${key}`)
  }

  const MAX_INBOUND_SIZE = 30 * 1024 * 1024

  const s3Response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  )

  const bodyStream = s3Response.Body
  if (!bodyStream) throw new Error(`Empty S3 object: ${bucket}/${key}`)

  if (s3Response.ContentLength && s3Response.ContentLength > MAX_INBOUND_SIZE) {
    throw new Error(`Inbound email too large: ${s3Response.ContentLength} bytes (max ${MAX_INBOUND_SIZE})`)
  }

  const bodyBytes = await bodyStream.transformToByteArray()

  if (bodyBytes.length > MAX_INBOUND_SIZE) {
    throw new Error(`Inbound email too large: ${bodyBytes.length} bytes (max ${MAX_INBOUND_SIZE})`)
  }

  const parsed = await simpleParser(Buffer.from(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength))

  // Route to inbox by matching destination addresses
  const destination = mail.destination.map((d) => d.toLowerCase())
  const inbox = await findInboxForAddress(db, config, destination)

  if (!inbox) return null

  if (inbox.status === 'paused') return null

  const { organizationId, agentId } = inbox

  // SNS delivers at least once, and an old notification can be replayed. Store each message only once.
  const [existing] = await db
    .select({ id: inboxMessages.id, threadId: inboxMessages.threadId, blocked: inboxMessages.blocked })
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inbox.id),
        eq(inboxMessages.direction, 'inbound'),
        eq(inboxMessages.sesMessageId, mail.messageId)))
    .limit(1)
  if (existing) {
    return { organizationId, agentId, messageId: existing.id, inboxId: inbox.id, threadId: existing.threadId, blocked: existing.blocked, duplicate: true }
  }

  // Resolve or create thread
  const inReplyTo = parsed.inReplyTo
    ? (typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo : undefined)
    : undefined
  const references = parsed.references
    ? (Array.isArray(parsed.references) ? parsed.references : [parsed.references]).slice(-MAX_REFERENCES)
    : undefined

  const sender = soleSender(parsed)
  const fromEmail = sender ?? (addressesIn(parsed.from)[0] || extractEmail(mail.source))
  // SES checked one domain. When the message does not name exactly one sender, nobody knows whether it was this one
  if (!sender) authentication.dmarc = 'FAIL'
  const toEmails = destination

  const [agent] = await db
    .select()
    .from(agents)
    .where(inOrganization(agents, organizationId, eq(agents.id, agentId ?? '')))
    .limit(1)
  const { trust, blocked } = agent
    ? await judgeInbound(db, agent, inbox.id, { from: fromEmail, authentication })
    : { trust: null, blocked: false }

  // Blocked mail joins no conversation, so nothing of it can reach the agent through a thread
  const thread = blocked ? null : await resolveThread(db, organizationId, inbox.id, {
    inReplyTo,
    references,
    subject: parsed.subject,
    from: fromEmail,
    to: toEmails,
  })

  const threadId = thread?.threadId ?? null

  // Extract reply content
  const extractedText = parsed.text ? extractTextReply(parsed.text) : null
  // mailparser sets html to false (not undefined) when there is no HTML part
  const html = typeof parsed.html === 'string' ? parsed.html : null
  const extractedHtml = html ? extractHtmlReply(html) : null

  // Parse attachments
  const attachments = (parsed.attachments ?? []).map((att) => {
    const rawName = att.filename ?? att.cid ?? 'unnamed'
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.')
    return {
      filename: att.filename ?? 'attachment',
      contentType: att.contentType,
      size: att.size,
      s3Key: `${key}/attachments/${safeName}`,
    }
  })

  const headers = headersToRecord(parsed.headers)

  // Store message
  const messageId = generateId('inboxMessage')
  await db.insert(inboxMessages).values({
    organizationId,
    id: messageId,
    inboxId: inbox.id,
    direction: 'inbound',
    from: fromEmail,
    to: toEmails,
    cc: parsed.cc ? addressesIn(parsed.cc) : null,
    subject: parsed.subject ?? null,
    html,
    text: parsed.text ?? null,
    extractedHtml,
    extractedText,
    threadId,
    messageId: parsed.messageId ?? null,
    inReplyTo: inReplyTo ?? null,
    references: references ?? null,
    sesMessageId: mail.messageId,
    attachments: attachments.length > 0 ? attachments : null,
    rawMimePath: `${bucket}/${key}`,
    headers,
    authentication,
    trust,
    blocked,
    automatic: parsed.headers.has('list') || isAutomatic(headers, fromEmail),
    warnings: warningsFor({
      html,
      text: parsed.text ?? null,
      subject: parsed.subject ?? null,
      from: fromEmail,
      replyTo: addressesIn(parsed.replyTo),
      senderCheckFailed: verification(authentication) === 'failed',
    }),
  })

  if (threadId) await incrementThreadCount(db, organizationId, threadId, fromEmail)
  if (blocked) {
    await audit(db, organizationId, { actor: 'system', action: 'message.blocked', agentId, target: fromEmail, detail: { message: messageId, trust } })
  }

  return { organizationId, agentId, messageId, inboxId: inbox.id, threadId, blocked }
}

async function findInboxForAddress(db: DB, config: Config, addresses: string[]) {
  // Exact match first
  for (const addr of addresses) {
    const [inbox] = await db
      .select()
      .from(inboxes)
      // cross-organization: the address is unique on the server and says whose mail this is
      .where(eq(inboxes.emailAddress, addr))
      .limit(1)
    if (inbox) return inbox
  }

  // Catch-all fallback. It only catches mail for domains of its own organization, never another one's.
  for (const addr of addresses) {
    const owner = await organizationForAddress(db, addr)
    const organizationId = owner ?? (isMultiTenant(config) ? null : DEFAULT_ORGANIZATION_ID)
    if (!organizationId) continue
    const [catchAll] = await db
      .select()
      .from(inboxes)
      .where(inOrganization(inboxes, organizationId, eq(inboxes.catchAll, true)))
      .limit(1)
    if (catchAll) return catchAll
  }

  return null
}

function extractEmail(text: string): string {
  const match = text.match(/<([^>]+)>/)
  return match ? match[1].toLowerCase() : text.toLowerCase().trim()
}

/** The addresses of a header as the parser found them. A name can hold something that looks like an address. */
function addressesIn(header: AddressObject | AddressObject[] | undefined): string[] {
  const entries = [header ?? []].flat().flatMap(({ value }) => value)
  return entries
    .flatMap((entry) => entry.group ?? [entry])
    .map(({ address }) => address?.toLowerCase().trim() ?? '')
    .filter((address) => address.includes('@'))
}

/** The sender, when the message has exactly one From line with exactly one address in it. */
function soleSender(parsed: ParsedMail): string | null {
  if (parsed.headerLines.filter(({ key }) => key === 'from').length !== 1) return null
  const addresses = addressesIn(parsed.from)
  return addresses.length === 1 && parsed.from!.value.length === 1 && !parsed.from!.value[0].group ? addresses[0] : null
}

function headersToRecord(headers: ParsedMail['headers']): Record<string, string> {
  const result: Record<string, string> = {}
  if (headers) {
    headers.forEach((value, key) => {
      if (typeof value === 'string') {
        result[key] = value
      } else if (value && typeof value === 'object' && 'text' in value) {
        result[key] = (value as { text: string }).text
      }
    })
  }
  return result
}
