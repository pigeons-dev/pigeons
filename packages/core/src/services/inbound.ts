import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { eq } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, agents, inboxes, inboxMessages, type MessageAuthentication } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { domainOf, isMultiTenant, organizationForAddress } from './domain-policy.js'
import { isAutomatic, warningsFor } from './message-checks.js'
import { judgeInbound, knownDomains, verification } from './policy.js'
import { suspicion } from './screening.js'
import { generateId } from '../utils/id.js'
import { resolveThread, incrementThreadCount } from './threading.js'
import { extractTextReply, extractHtmlReply } from './reply-extractor.js'
import type { DB } from '../db/index.js'
import { awsClientConfig } from '../utils/aws.js'
import { withoutAddresses } from '../utils/log.js'
import { NotFoundError } from '../utils/errors.js'
import { textOf } from './attachments.js'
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

const parsing = () => ({
  maxHtmlLengthToParse: MAX_HTML_TO_TEXT,
  // Not used here, and both read the whole text once more
  skipTextToHtml: true,
  skipTextLinks: true,
  // Pictures stay attachments. Written into the HTML they would make it many times larger
  skipImageLinks: true,
})

/**
 * One file of a received message. The message is stored as it arrived, in S3, and its files are not kept apart: the
 * original is read again and the file taken out of it. `at` is the place of the file in the message's list.
 */
export async function readReceivedFile(config: Config, rawMimePath: string | null, at: number, expected: { filename: string; size: number }) {
  const file = (await readReceivedFiles(config, rawMimePath, String(at)))[at]
  // The same message read twice gives the same files. If it does not, it is not the file that was listed
  if (!file || file.size !== expected.size) throw originalGone(String(at))
  return { filename: expected.filename, contentType: file.contentType, size: file.size, content: file.content }
}

const originalGone = (what: string) => new NotFoundError('Attachment', what, 'The original of this message is no longer in storage')

/** Every file of a received message, in the order the message lists them. */
export async function readReceivedFiles(config: Config, rawMimePath: string | null, what = 'files') {
  const gone = originalGone(what)
  if (!rawMimePath) throw gone
  const slash = rawMimePath.indexOf('/')
  const [bucket, key] = [rawMimePath.slice(0, slash), rawMimePath.slice(slash + 1)]
  if (slash < 1 || !key || (config.inboundS3Bucket && bucket !== config.inboundS3Bucket)) throw gone
  let bytes: Uint8Array
  try {
    const stored = await getS3Client(config).send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    if (!stored.Body || (stored.ContentLength ?? 0) > MAX_INBOUND_SIZE) throw gone
    bytes = await stored.Body.transformToByteArray()
  } catch (err) {
    if (err === gone || (err as { name?: string }).name === 'NoSuchKey' || (err as { name?: string }).name === 'NotFound') throw gone
    throw err
  }
  if (bytes.length > MAX_INBOUND_SIZE) throw gone
  const parsed = await simpleParser(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), parsing())
  return (parsed.attachments ?? []).slice(0, MAX_ATTACHMENTS).map((file) => ({ filename: file.filename ?? 'attachment', contentType: String(file.contentType), size: file.size, content: file.content }))
}

/** Each one is looked up. Honest mail names the messages of its conversation, newest last */
const MAX_REFERENCES = 100

// Strangers decide how large a message is. The whole of it stays in S3. What is read into the database, and from
// there into answers and into the context of a model, is cut to these sizes.
const MAX_INBOUND_SIZE = 30 * 1024 * 1024
/** Turning HTML into text takes time that grows with the square of its size: 10 MB of table cells took 50 seconds */
const MAX_HTML_TO_TEXT = 256 * 1024
const MAX_BODY = 1024 * 1024
const MAX_SUBJECT = 998
const MAX_HEADERS = 200
const MAX_HEADER_VALUE = 2000
const MAX_ATTACHMENTS = 100
const MAX_ADDRESSES = 100
/** A message id as mail programs write it. Anything else would break the headers of an answer */
const MESSAGE_ID = /^<[^<>\s]{1,250}>$/

const cut = (text: string, length: number) => (text.length > length ? text.slice(0, length) : text)

/** Removes `<tag ...>` up to its `</tag>` by walking forward once, however often the tag is opened. */
function withoutElement(html: string, tag: string): string {
  const lower = html.toLowerCase()
  let out = ''
  let at = 0
  for (;;) {
    const start = lower.indexOf(`<${tag}`, at)
    if (start === -1) return out + html.slice(at)
    out += html.slice(at, start)
    const end = lower.indexOf(`</${tag}`, start)
    if (end === -1) return out
    const close = lower.indexOf('>', end)
    at = close === -1 ? html.length : close + 1
  }
}

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/** The words of HTML that is too large to convert properly, without its layout. */
function roughText(html: string): string {
  return withoutElement(withoutElement(cut(html, MAX_HTML_TO_TEXT), 'style'), 'script')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity])
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/(?:\s*\n){3,}/g, '\n\n')
    .trim()
}

export async function processInboundEmail(
  db: DB,
  config: Config,
  notification: SesNotification,
): Promise<{ organizationId: string; agentId: string | null; messageId: string; inboxId: string; threadId: string | null; blocked: boolean; held?: boolean; duplicate?: boolean } | null> {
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

  const s3Response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  )

  const bodyStream = s3Response.Body
  if (!bodyStream) throw new Error(`Empty S3 object: ${bucket}/${key}`)

  // Asking again would not make it smaller or readable, so these are dropped and SNS is not made to send them again
  if (s3Response.ContentLength && s3Response.ContentLength > MAX_INBOUND_SIZE) {
    console.warn(`Dropped an inbound email of ${s3Response.ContentLength} bytes, which is over the limit of ${MAX_INBOUND_SIZE}`)
    return null
  }

  const bodyBytes = await bodyStream.transformToByteArray()

  if (bodyBytes.length > MAX_INBOUND_SIZE) {
    console.warn(`Dropped an inbound email of ${bodyBytes.length} bytes, which is over the limit of ${MAX_INBOUND_SIZE}`)
    return null
  }

  let parsed: ParsedMail
  try {
    parsed = await simpleParser(Buffer.from(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength), parsing())
  } catch (err) {
    console.warn(`Dropped an inbound email that cannot be read: ${err instanceof Error ? withoutAddresses(err.message.slice(0, 200)) : 'unknown reason'}`)
    return null
  }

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
  const inReplyTo = typeof parsed.inReplyTo === 'string' ? firstMessageId(parsed.inReplyTo) : undefined
  const listed = [parsed.references ?? []].flat().filter((id) => MESSAGE_ID.test(id)).slice(-MAX_REFERENCES)
  const references = listed.length > 0 ? listed : undefined

  const sender = soleSender(parsed, mail.commonHeaders?.from)
  const fromEmail = sender ?? (addressesIn(parsed.from)[0] || extractEmail(mail.source))
  // SES checked one domain. When the message does not name exactly one sender, nobody knows whether it was this one
  if (!sender) authentication.dmarc = 'FAIL'
  else if (authentication.spf === 'PASS' && domainOf(extractEmail(mail.source ?? '')) === domainOf(sender)) authentication.spfAligned = true
  const toEmails = destination
  const subject = parsed.subject ? cut(parsed.subject, MAX_SUBJECT) : undefined

  const [agent] = await db
    .select()
    .from(agents)
    .where(inOrganization(agents, organizationId, eq(agents.id, agentId ?? '')))
    .limit(1)
  const judged = agent
    ? await judgeInbound(db, agent, inbox.id, { from: fromEmail, authentication })
    : { trust: null, blocked: false }
  const { trust } = judged

  // mailparser sets html to false (not undefined) when there is no HTML part
  const wholeHtml = typeof parsed.html === 'string' ? parsed.html : null
  // HTML that was too large to convert still has words in it
  const wholeText = parsed.text?.trim() ? parsed.text : wholeHtml ? roughText(wholeHtml) : null
  const truncated = (wholeHtml?.length ?? 0) > MAX_BODY || (wholeText?.length ?? 0) > MAX_BODY
  const html = wholeHtml && cut(wholeHtml, MAX_BODY)
  const text = wholeText && cut(wholeText, MAX_BODY)

  const warnings = warningsFor({
    html,
    text,
    subject: subject ?? null,
    from: fromEmail,
    replyTo: addressesIn(parsed.replyTo),
    senderCheckFailed: verification(authentication) === 'failed',
    knownDomains: agent ? await knownDomains(db, agent, inbox.id) : undefined,
    // The agent is shown these as well, and a stranger chose them
    also: [
      ...[parsed.from?.text ?? '', ...(parsed.attachments ?? []).slice(0, MAX_ATTACHMENTS).map((attachment) => attachment.filename ?? '')].map((text) => cut(text, MAX_HEADER_VALUE)),
      // A text file is read like the message. Other files are not opened
      textOf((parsed.attachments ?? []).slice(0, MAX_ATTACHMENTS).map((file) => ({ filename: file.filename ?? '', contentType: String(file.contentType), content: file.content })), MAX_BODY),
    ],
  })
  if (truncated) warnings.push('truncated')

  // With screening set to hold, mail that looks like an attempt to steer the agent waits for an operator. Like
  // blocked mail it is kept out of the agent's sight in every way, until it is released
  const held = !judged.blocked && agent?.inboundScreening === 'hold' && suspicion(warnings) !== null
  const blocked = judged.blocked || held

  // Blocked mail joins no conversation, so nothing of it can reach the agent through a thread
  const thread = blocked ? null : await resolveThread(db, organizationId, inbox.id, {
    inReplyTo,
    references,
    subject,
    from: fromEmail,
    to: toEmails,
  })

  const threadId = thread?.threadId ?? null

  // Extract reply content
  const extractedText = text ? extractTextReply(text) : null
  const extractedHtml = html ? extractHtmlReply(html) : null

  // Parse attachments
  const attachments = (parsed.attachments ?? []).slice(0, MAX_ATTACHMENTS).map((att) => {
    const rawName = cut(att.filename ?? att.cid ?? 'unnamed', 255)
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.')
    return {
      filename: att.filename ? cut(att.filename, 255) : 'attachment',
      contentType: cut(String(att.contentType), 255),
      size: att.size,
      s3Key: `${key}/attachments/${safeName}`,
    }
  })

  const headers = headersToRecord(parsed)

  // Store message
  const messageId = generateId('inboxMessage')
  await db.insert(inboxMessages).values({
    organizationId,
    id: messageId,
    inboxId: inbox.id,
    direction: 'inbound',
    from: fromEmail,
    envelopeFrom: mail.source ? cut(extractEmail(mail.source), 320) : null,
    to: toEmails,
    cc: parsed.cc ? addressesIn(parsed.cc) : null,
    subject: subject ?? null,
    html,
    text,
    extractedHtml,
    extractedText,
    threadId,
    messageId: typeof parsed.messageId === 'string' ? (firstMessageId(parsed.messageId) ?? null) : null,
    inReplyTo: inReplyTo ?? null,
    references: references ?? null,
    sesMessageId: mail.messageId,
    attachments: attachments.length > 0 ? attachments : null,
    rawMimePath: `${bucket}/${key}`,
    headers,
    authentication,
    trust,
    blocked,
    review: held ? 'pending' : null,
    automatic: parsed.headers.has('list') || isAutomatic(headers, fromEmail),
    warnings,
  })

  if (threadId) await incrementThreadCount(db, organizationId, threadId, fromEmail)
  if (held) {
    await audit(db, organizationId, { actor: 'system', action: 'message.held_for_review', agentId, target: fromEmail, detail: { message: messageId, warnings: suspicion(warnings) } })
  } else if (blocked) {
    await audit(db, organizationId, { actor: 'system', action: 'message.blocked', agentId, target: fromEmail, detail: { message: messageId, trust } })
  }

  return { organizationId, agentId, messageId, inboxId: inbox.id, threadId, blocked, held }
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

const firstMessageId = (header: string) => header.match(/<[^<>\s]{1,250}>/)?.[0]

/** The addresses of a header as the parser found them. A name can hold something that looks like an address. */
function addressesIn(header: AddressObject | AddressObject[] | undefined): string[] {
  const entries = [header ?? []].flat().flatMap(({ value }) => value)
  return entries
    .flatMap((entry) => entry.group ?? [entry])
    .map(({ address }) => address?.toLowerCase().trim() ?? '')
    .filter((address) => address.includes('@'))
    .slice(0, MAX_ADDRESSES)
}

/** Anything that looks like an address, wherever it stands in a line */
const ADDRESS_LIKE = /[^\s<>()[\]",;:\\]+@[^\s<>()[\]",;:\\]+/g
/** An address that every mail program reads the same way: one @, no quotes, and a domain of plain letters */
const PLAIN_ADDRESS = /^[^\s@"<>()[\],;:\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/

/**
 * The sender, when the message has exactly one From line that names exactly one address, whoever reads it.
 *
 * SES checked the domain of the address it found in that line, and this parser may find another one: mail programs do
 * not agree on lines such as `<a@one.example> <b@two.example>`. So when the line holds anything else that looks like
 * an address, in the name, in a comment or after decoding, the sender counts as not confirmed.
 */
function soleSender(parsed: ParsedMail, readBySes: string[] | undefined): string | null {
  const lines = parsed.headerLines.filter(({ key }) => key === 'from')
  if (lines.length !== 1) return null
  const addresses = addressesIn(parsed.from)
  if (addresses.length !== 1 || parsed.from!.value.length !== 1 || parsed.from!.value[0].group) return null
  const [sender] = addresses
  if (!PLAIN_ADDRESS.test(sender)) return null

  // The line itself has one of the three shapes everybody reads alike: the address, a name before the address in
  // brackets, or the address before a name in parentheses
  const line = lines[0].line.replace(/^from:/i, '').replace(/\r?\n[ \t]+/g, ' ').trim().toLowerCase()
  const name = line.endsWith(`<${sender}>`) ? line.slice(0, -sender.length - 2) : null
  const shaped = line === sender || (name !== null && !/[<>]/.test(name)) || (line.startsWith(sender) && /^\s*\([^()<>]*\)$/.test(line.slice(sender.length)))
  if (!shaped) return null

  const written = [line, parsed.from!.text, parsed.from!.value[0].name, ...(Array.isArray(readBySes) ? readBySes : [])]
  const named = written.flatMap((text) => String(text ?? '').toLowerCase().match(ADDRESS_LIKE) ?? [])
  const same = (address: string) => address.replace(/^'+|['.]+$/g, '') === sender
  return named.every(same) ? sender : null
}

function headersToRecord({ headers, headerLines }: ParsedMail): Record<string, string> {
  const result: Record<string, string> = {}
  let kept = 0
  const keep = (name: string, value: string) => {
    if (kept >= MAX_HEADERS) return
    result[cut(name, 100)] = cut(value, MAX_HEADER_VALUE)
    kept++
  }
  headers?.forEach((value, key) => {
    const text = typeof value === 'string' ? value : value && typeof value === 'object' && 'text' in value ? (value as { text: unknown }).text : undefined
    if (typeof text === 'string') keep(key, text)
  })
  // The parser gathers these into one value of its own. They say how to leave a list, so they are kept as written
  for (const { key, line } of headerLines ?? []) {
    if (key.startsWith('list-')) keep(key, line.slice(line.indexOf(':') + 1).replace(/\s+/g, ' ').trim())
  }
  return result
}
