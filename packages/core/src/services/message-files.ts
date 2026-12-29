import { eq } from 'drizzle-orm'
import { emails, inboxMessages } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { readStoredAttachment } from './attachments.js'
import { readReceivedFile } from './inbound.js'
import { getInbox } from './inbox-service.js'
import { NotFoundError } from '../utils/errors.js'
import { gate } from '../utils/gate.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

// Handing out a file of a message. A file that was sent is kept in the database. One that was received is taken
// out of the original message in S3 each time it is asked for.

/**
 * Reading an original again takes a moment, and its whole size in memory: up to thirty megabytes, and as much again
 * while it is taken apart. So three are read at a time on a server, one for an organization, and eight more of an
 * organization may wait their turn.
 */
export const readingOriginals = gate({ atOnce: 3, waitingEach: 8 })

/**
 * A file of a message in a mailbox. Whoever may not read the message may not read its files: mail that is blocked,
 * or held for an operator, is not found by an agent here either.
 */
export async function messageFile(db: DB, config: Config, organizationId: string, inboxId: string, messageId: string, fileId: string, opts: { includeBlocked?: boolean } = {}) {
  await getInbox(db, organizationId, inboxId)
  const [message] = await db
    .select({ id: inboxMessages.id, direction: inboxMessages.direction, attachments: inboxMessages.attachments, rawMimePath: inboxMessages.rawMimePath })
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.id, messageId), opts.includeBlocked ? undefined : eq(inboxMessages.blocked, false)))
    .limit(1)
  if (!message) throw new NotFoundError('Message', messageId)

  const listed = message.attachments ?? []
  if (message.direction === 'outbound') {
    if (!listed.some((file) => file.id === fileId)) throw new NotFoundError('Attachment', fileId)
    return readStoredAttachment(db, organizationId, { type: 'message', id: message.id }, fileId)
  }
  const at = /^\d{1,3}$/.test(fileId) ? Number(fileId) : -1
  const expected = listed[at]
  if (!expected) throw new NotFoundError('Attachment', fileId)
  return readingOriginals(organizationId, () => readReceivedFile(config, message.rawMimePath, at, expected))
}

/** A file of an email that was sent with the API. */
export async function emailFile(db: DB, organizationId: string, emailId: string, fileId: string) {
  const [email] = await db.select({ id: emails.id }).from(emails).where(inOrganization(emails, organizationId, eq(emails.id, emailId))).limit(1)
  if (!email) throw new NotFoundError('Email', emailId)
  return readStoredAttachment(db, organizationId, { type: 'email', id: email.id }, fileId)
}
