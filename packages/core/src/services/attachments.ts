import { createHash } from 'node:crypto'
import { and, eq, exists, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm'
import { approvals, attachments, emails, inboxMessages, scheduledMessages, type AttachmentInfo } from '../db/schema.js'
import { deleteInParts, inParts, inPartsOf } from '../db/batches.js'
import { inOrganization } from '../db/scope.js'
import { AppError, NotFoundError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

// Files that go out with a message. They are checked when the request arrives, kept in the database while the
// message waits in the queue or for a person, handed to SES when it is sent, and cleared some time after.

/** What a caller sends: the file as base64 */
export interface AttachmentInput {
  filename: string
  contentType?: string
  content: string
}

/** A file that passed the checks */
export interface Attachment {
  filename: string
  contentType: string
  size: number
  sha256: string
  content: Buffer
}

export type Owner = { type: 'email' | 'message' | 'approval' | 'scheduled'; id: string }

export const ATTACHMENT_LIMITS = {
  /** Files in one message */
  files: 10,
  /** All files of one message together. SES takes 40 MB for a whole message, encoded */
  totalBytes: 10 * 1024 * 1024,
  filename: 255,
}

/**
 * File types that run on the computer of whoever opens them. SES refuses them, and so do most mail servers. They
 * are refused here as well, so that the answer comes at once and not when a queued message is sent.
 */
const RUNS_ON_OPENING = new Set(
  ('ade adp app asp bas bat cer chm cmd com cpl crt csh der exe fxp gadget hlp hta inf ins isp its js jse ksh lib lnk mad maf mag mam maq mar mas mat mau mav maw ' +
    'mda mdb mde mdt mdw mdz msc msh msh1 msh2 mshxml msh1xml msh2xml msi msp mst ops pcd pif plg prf prg reg scf scr sct shb shs sys ps1 ps1xml ps2 ps2xml psc1 psc2 ' +
    'tmp url vb vbe vbs vps vsmacros vss vst vsw vxd ws wsc wsf wsh xnk jar dmg').split(' '),
)

const TYPES: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', xml: 'application/xml', html: 'text/html', md: 'text/markdown', ics: 'text/calendar',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  zip: 'application/zip', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4',
}

const invalid = (message: string, code = 'invalid_attachment') => new ValidationError(message, code)

/**
 * A file name as it may stand in an email: one name, with no folder in front of it and nothing that could start a
 * new header line or hide the real ending from the person who gets it.
 */
function checkedName(given: unknown, at: number): string {
  if (typeof given !== 'string') throw invalid(`Attachment ${at + 1} needs a filename`)
  const name = given.normalize('NFC').trim()
  if (!name || name.length > ATTACHMENT_LIMITS.filename) throw invalid(`The filename of attachment ${at + 1} must have 1 to ${ATTACHMENT_LIMITS.filename} characters`)
  // Control characters, the marks that turn the direction of text around, and what separates folders
  if (/[\u0000-\u001f\u007f\u0080-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\\/"<>|:*?]/.test(name) || name === '.' || name === '..') {
    throw invalid(`'${name.replace(/[^\x20-\x7e]/g, '?').slice(0, 60)}' is not a filename that can be sent. Use a plain name such as report.pdf`)
  }
  // Windows drops dots and spaces at the end, so "invoice.pdf.exe." would be read as an .exe
  const ending = name.replace(/[. ]+$/, '').split('.').pop()!.toLowerCase()
  if (name.includes('.') && RUNS_ON_OPENING.has(ending)) {
    throw invalid(`Files of the type .${ending} are not sent: they run on the computer of whoever opens them`, 'attachment_type_refused')
  }
  return name
}

function checkedType(given: unknown, filename: string): string {
  if (typeof given === 'string' && given.trim()) {
    const type = given.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,80}$/.test(type)) throw invalid(`'${type.slice(0, 60)}' is not a content type. Use one such as application/pdf, or leave it out`)
    // A part that says it is a message, or parts of one, is opened by mail programs as mail inside the mail, with
    // a sender and a subject of its own. It goes as a plain file, which is what it is here
    if (/^(message|multipart)\//.test(type)) return 'application/octet-stream'
    return type
  }
  return TYPES[filename.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Files that are passed on from another message, made fit to send. A received file has whatever name its sender
 * gave it: what a name may not hold is replaced, and a program is left out and named in the answer. The limits on
 * number and size are those of any message.
 */
export function prepareForwarded(files: Array<{ filename: string; contentType: string; content: Buffer }>): { files: Attachment[]; leftOut: string[] } {
  const kept: Attachment[] = []
  const leftOut: string[] = []
  const names = new Set<string>()
  let total = 0
  for (const file of files) {
    const plain = file.filename.normalize('NFC').replace(/[\u0000-\u001f\u007f\u0080-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\\/"<>|:*?]/g, '_').replace(/^\.+$/, '_').trim().slice(0, ATTACHMENT_LIMITS.filename) || 'attachment'
    const shown = plain.replace(/[^\x20-\x7e]/g, '?').slice(0, 80)
    const ending = plain.replace(/[. ]+$/, '').split('.').pop()!.toLowerCase()
    if ((plain.includes('.') && RUNS_ON_OPENING.has(ending)) || file.content.length === 0) {
      leftOut.push(shown)
      continue
    }
    // Two files of one name: the later one says which it is
    let filename = plain
    for (let n = 2; names.has(filename.toLowerCase()); n++) filename = plain.replace(/(\.[^.]*)?$/, ` (${n})$1`)
    names.add(filename.toLowerCase())
    total += file.content.length
    kept.push({ filename, contentType: checkedTypeOr(file.contentType, filename), size: file.content.length, sha256: createHash('sha256').update(file.content).digest('hex'), content: file.content })
  }
  if (kept.length > ATTACHMENT_LIMITS.files) throw invalid(`The message has ${kept.length} files, and a message takes at most ${ATTACHMENT_LIMITS.files}. Forward it without them: includeAttachments false`, 'too_many_attachments')
  if (total > ATTACHMENT_LIMITS.totalBytes) {
    throw invalid(`The files of the message are more than ${ATTACHMENT_LIMITS.totalBytes / 1024 / 1024} MB together. Forward it without them: includeAttachments false`, 'attachments_too_large')
  }
  return { files: kept, leftOut }
}

/** The type a file came with when it is one, and otherwise what its name says. */
function checkedTypeOr(given: string, filename: string): string {
  try {
    return checkedType(given, filename)
  } catch {
    return checkedType(undefined, filename)
  }
}

/** Checks the files of a request and decodes them. Throws a `ValidationError` that says which file and why. */
export function prepareAttachments(inputs: AttachmentInput[] | undefined): Attachment[] {
  if (!inputs || inputs.length === 0) return []
  if (inputs.length > ATTACHMENT_LIMITS.files) throw invalid(`A message takes at most ${ATTACHMENT_LIMITS.files} attachments`, 'too_many_attachments')
  let total = 0
  const names = new Set<string>()
  return inputs.map((input, at) => {
    const filename = checkedName(input?.filename, at)
    if (names.has(filename.toLowerCase())) throw invalid(`Two attachments are called '${filename}'. Give each its own name`)
    names.add(filename.toLowerCase())
    if (typeof input.content !== 'string' || input.content.length === 0) throw invalid(`Attachment '${filename}' has no content. Send the file as base64 in 'content'`)
    // Decoding skips what is not base64, so a text that is something else would quietly become a broken file
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.content) || input.content.length % 4 !== 0) throw invalid(`The content of '${filename}' is not base64`)
    const content = Buffer.from(input.content, 'base64')
    if (content.length === 0) throw invalid(`Attachment '${filename}' is empty`)
    total += content.length
    if (total > ATTACHMENT_LIMITS.totalBytes) {
      throw invalid(`The attachments of a message may be ${ATTACHMENT_LIMITS.totalBytes / 1024 / 1024} MB together`, 'attachments_too_large')
    }
    return { filename, contentType: checkedType(input.contentType, filename), size: content.length, sha256: createHash('sha256').update(content).digest('hex'), content }
  })
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|x-sh|x-ndjson|csv|x-www-form-urlencoded|javascript|sql)\b)/
const TEXT_ENDINGS = /\.(txt|csv|tsv|json|xml|ya?ml|md|html?|env|ini|conf|cfg|log|sql|sh|pem|key|toml|properties)$/i
/** How much of a file is read as text for the checks on what goes out and what comes in */
const READ_AS_TEXT = 1024 * 1024

/**
 * What can be read of files as text, for the same checks the message itself gets. A file of another kind, such as a
 * PDF or an archive, is not opened: what is inside it is not checked.
 */
export function textOf(files: Array<{ filename: string; contentType: string; content: Buffer }>, most = Infinity): string {
  const texts: string[] = []
  let read = 0
  for (const file of files) {
    if (read >= most) break
    if (!TEXT_TYPES.test(file.contentType) && !TEXT_ENDINGS.test(file.filename)) continue
    const text = file.content.subarray(0, Math.min(READ_AS_TEXT, most - read)).toString('utf8')
    read += text.length
    texts.push(text)
  }
  return texts.join('\n')
}

/** Files that may wait at one time for one agent, or in one mailbox: held for approval, or set for later */
const MAX_WAITING_BYTES = 50 * 1024 * 1024

/**
 * Makes sure the files of a message that is about to wait have room. Messages wait in the database, with their
 * files. Without a limit a single key could fill it: a hundred held messages of ten megabytes are a gigabyte.
 */
export async function requireRoomForWaitingFiles(db: DB, organizationId: string, owners: { type: 'approval' | 'scheduled'; ids: string[] }, files: Attachment[]): Promise<void> {
  const coming = files.reduce((sum, file) => sum + file.size, 0)
  if (coming === 0) return
  const [{ kept }] =
    owners.ids.length === 0
      ? [{ kept: 0 }]
      : await db
          .select({ kept: sql<number>`coalesce(sum(${attachments.size}), 0)` })
          .from(attachments)
          .where(inOrganization(attachments, organizationId, eq(attachments.ownerType, owners.type), inArray(attachments.ownerId, owners.ids), isNotNull(attachments.content)))
  if (Number(kept) + coming > MAX_WAITING_BYTES) {
    throw new AppError(
      'rate_limit_error',
      `Messages that wait already hold ${Math.round(Number(kept) / 1024 / 1024)} MB of files, and ${MAX_WAITING_BYTES / 1024 / 1024} MB is the most. Wait for them to go, or cancel some`,
      'too_many_files_waiting',
      429,
    )
  }
}

const info = ({ id, filename, contentType, size }: AttachmentInfo): AttachmentInfo => ({ id, filename, contentType, size })

/** Keeps the files of a message. Returns what is shown of them. */
export async function storeAttachments(db: DB, organizationId: string, owner: Owner, files: Attachment[]): Promise<AttachmentInfo[]> {
  const stored: AttachmentInfo[] = []
  for (const file of files) {
    const id = generateId('attachment')
    // Named one by one: a file that was read from where it was kept carries the id it had there
    const { filename, contentType, size, sha256, content } = file
    await db.insert(attachments).values({ id, organizationId, ownerType: owner.type, ownerId: owner.id, filename, contentType, size, sha256, content })
    stored.push({ id, filename, contentType, size })
  }
  return stored
}

/** The files of a message, with their content, in the order they were given. */
export async function loadAttachments(db: DB, organizationId: string, owner: Owner): Promise<Array<Attachment & { id: string }>> {
  const rows = await db
    .select()
    .from(attachments)
    .where(inOrganization(attachments, organizationId, eq(attachments.ownerType, owner.type), eq(attachments.ownerId, owner.id)))
    .orderBy(sql`rowid`)
  return rows.map((row) => {
    if (!row.content) throw new ValidationError(`The file '${row.filename}' is no longer kept, so this message cannot be sent any more`, 'attachment_gone')
    return { id: row.id, filename: row.filename, contentType: row.contentType, size: row.size, sha256: row.sha256, content: row.content }
  })
}

/** An approved message is sent: its files now belong to the message in the mailbox. */
export async function moveAttachments(db: DB, organizationId: string, from: Owner, to: Owner): Promise<AttachmentInfo[]> {
  const moved = await db
    .update(attachments)
    .set({ ownerType: to.type, ownerId: to.id })
    .where(inOrganization(attachments, organizationId, eq(attachments.ownerType, from.type), eq(attachments.ownerId, from.id)))
    .returning({ id: attachments.id, filename: attachments.filename, contentType: attachments.contentType, size: attachments.size })
  return moved.map(info)
}

/** One file of a message, to hand out. */
export async function readStoredAttachment(db: DB, organizationId: string, owner: Owner, attachmentId: string) {
  const [row] = await db
    .select()
    .from(attachments)
    .where(inOrganization(attachments, organizationId, eq(attachments.ownerType, owner.type), eq(attachments.ownerId, owner.id), eq(attachments.id, attachmentId)))
    .limit(1)
  if (!row) throw new NotFoundError('Attachment', attachmentId)
  if (!row.content) throw new NotFoundError('Attachment', attachmentId, 'The file itself is no longer kept. Its name, size and checksum are still with the message')
  return { filename: row.filename, contentType: row.contentType, size: row.size, content: row.content }
}

/** What files belong to */
export type AttachmentOwner = 'message' | 'email' | 'approval' | 'scheduled'

/** Removes the files of things that were just deleted. Found by their owner, so only those files are read. */
export async function dropAttachmentsOf(db: DB, organizationId: string, ownerType: AttachmentOwner, ids: string[]): Promise<void> {
  for (const part of inParts([...new Set(ids)])) {
    await deleteInParts(db, attachments, inOrganization(attachments, organizationId, eq(attachments.ownerType, ownerType), inArray(attachments.ownerId, part)))
  }
}

/**
 * Removes files whose message is gone for any reason: deleted, erased with a person, or a held message that was
 * rejected, expired or taken back. Once a day, a stretch of files at a time. Whoever deletes messages drops their
 * files at once, with `dropAttachmentsOf`.
 */
export async function sweepAttachments(db: DB): Promise<void> {
  const gone: Array<[AttachmentOwner, SQL]> = [
    ['message', sql`not exists (select 1 from ${inboxMessages} where ${inboxMessages.id} = ${attachments.ownerId} and ${inboxMessages.organizationId} = ${attachments.organizationId})`],
    ['email', sql`not exists (select 1 from ${emails} where ${emails.id} = ${attachments.ownerId} and ${emails.organizationId} = ${attachments.organizationId})`],
    // Messages that waited for a person and will not be sent
    [
      'approval',
      sql`not exists (select 1 from ${approvals} where ${approvals.id} = ${attachments.ownerId} and ${approvals.organizationId} = ${attachments.organizationId} and ${approvals.status} = 'pending')`,
    ],
    // Messages that waited for their time and went, or were taken back
    [
      'scheduled',
      sql`not exists (select 1 from ${scheduledMessages} where ${scheduledMessages.id} = ${attachments.ownerId} and ${scheduledMessages.organizationId} = ${attachments.organizationId} and ${scheduledMessages.status} = 'scheduled')`,
    ],
  ]
  for (const [ownerType, orphaned] of gone) {
    // cross-organization: the daily run looks at every file once
    await deleteInParts(db, attachments, and(eq(attachments.ownerType, ownerType), orphaned)!, undefined, { walk: true })
  }
}

/**
 * Clears the content of files that went out some time ago. Their names, sizes and checksums stay with the message,
 * which is enough to say afterwards what was sent. Files of mail that still waits are not touched.
 */
export async function clearSentContent(db: DB, days: number): Promise<void> {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const old = and(isNotNull(attachments.content), lt(attachments.createdAt, cutoff))
  // cross-organization: the email of the file itself. One that is still queued or scheduled keeps its files
  const sent = db.select({ id: emails.id }).from(emails).where(and(eq(emails.id, attachments.ownerId), inArray(emails.status, ['sent', 'delivered', 'bounced', 'complained', 'failed'])))
  for (const which of [and(eq(attachments.ownerType, 'message'), old), and(eq(attachments.ownerType, 'email'), old, exists(sent))]) {
    // cross-organization: the operator sets one time for the whole server. An index has the files whose content is kept
    await inPartsOf(db, attachments, which!, (part) => db.update(attachments).set({ content: null }).where(part))
  }
}

/** The header that makes a browser save a file instead of showing it, with a name it cannot misread. */
export function downloadHeaders(file: { filename: string; contentType: string; size: number }): Record<string, string> {
  const plain = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return {
    // Never the type the sender claimed: a file from a stranger is not shown as a page of this server
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    'Content-Length': String(file.size),
    'Cache-Control': 'no-store, private',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Attachment-Content-Type': /^[\x21-\x7e]{1,150}$/.test(file.contentType) ? file.contentType : 'application/octet-stream',
  }
}
