import { eq } from 'drizzle-orm'
import { inboxMessages } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { loadAttachments, prepareForwarded, type Attachment } from './attachments.js'
import { readReceivedFiles } from './inbound.js'
import { readingOriginals } from './message-files.js'
import { sendInboxMessage, type SendResult, type Sender } from './inbox-sender.js'
import { stripSubjectPrefix } from './threading.js'
import { NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

// Passing a message on. What goes out is a new message of the mailbox, with the old one quoted under a note. It
// takes the same way out as any message: the same rules for who may be written to, the same checks on what it
// holds, and the same approval. Passing mail on is how a mailbox is emptied into someone else's hands, so nothing
// here goes around that.

export interface ForwardInput {
  to: string | string[]
  cc?: string[]
  /** What the agent says about it, above the quoted message */
  text?: string
  /** Leave the files of the message behind. They go along when this is not set */
  includeAttachments?: boolean
  labels?: string[]
}

/** The message as plain text under a line that says where it came from, the way mail programs do it. */
function quoted(message: { from: string; to: string[]; cc: string[] | null; subject: string | null; text: string | null; createdAt: string }, leftOut: string[]): string {
  const lines = [
    '---------- Forwarded message ----------',
    `From: ${message.from}`,
    `Date: ${new Date(message.createdAt).toUTCString()}`,
    `Subject: ${message.subject ?? ''}`,
    `To: ${message.to.join(', ')}`,
    ...(message.cc?.length ? [`Cc: ${message.cc.join(', ')}`] : []),
    '',
    message.text ?? '',
    ...(leftOut.length ? ['', `[Not passed on with this message: ${leftOut.join(', ')}]`] : []),
  ]
  return lines.join('\n')
}

/**
 * Sends a message of the mailbox on to someone else. Only its text is passed on, not its HTML: what a stranger
 * hid in the HTML of a message should not leave under the agent's name.
 */
export async function forwardMessage(
  db: DB,
  config: Config,
  organizationId: string,
  inboxId: string,
  messageId: string,
  input: ForwardInput,
  sender: Sender,
  opts: { includeBlocked?: boolean } = {},
): Promise<{ result: SendResult; leftOut: string[] }> {
  const [message] = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.id, messageId), opts.includeBlocked ? undefined : eq(inboxMessages.blocked, false)))
    .limit(1)
  if (!message) throw new NotFoundError('Message', messageId)

  let files: Attachment[] = []
  let leftOut: string[] = []
  if (input.includeAttachments !== false && message.attachments?.length) {
    const original =
      message.direction === 'inbound'
        ? await readingOriginals(organizationId, () => readReceivedFiles(config, message.rawMimePath))
        : await loadAttachments(db, organizationId, { type: 'message', id: message.id })
    ;({ files, leftOut } = prepareForwarded(original))
  }

  const note = input.text?.trim()
  const result = await sendInboxMessage(
    db,
    config,
    organizationId,
    inboxId,
    {
      to: input.to,
      cc: input.cc,
      labels: input.labels,
      subject: `Fwd: ${stripSubjectPrefix(message.subject ?? '') || '(no subject)'}`.slice(0, 998),
      text: `${note ? `${note}\n\n` : ''}${quoted(message, leftOut)}`,
    },
    { ...sender, files },
  )
  return { result, leftOut }
}
