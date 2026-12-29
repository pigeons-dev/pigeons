import { eq } from 'drizzle-orm'
import { agents, inboxes, inboxMessages, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { requireOwnDomain } from './domain-policy.js'
import { judgeOutbound, type OutboundVerdict } from './policy.js'
import { admit } from './sending.js'
import { fireWebhooks } from './webhook-service.js'
import { oneAtATime } from '../utils/one-at-a-time.js'
import { generateId } from '../utils/id.js'
import { fitsHeader, sendEmail, wireMessageId } from './email-sender.js'
import { loadAttachments, moveAttachments, prepareAttachments, storeAttachments, textOf, type Attachment, type AttachmentInput, type Owner } from './attachments.js'
import {
  generateThreadIndex,
  buildReferences,
  referencesHeader,
  isMessageId,
  resolveThread,
  incrementThreadCount,
  stripSubjectPrefix,
} from './threading.js'
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js'
import type { AttachmentInfo } from '../db/schema.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

export interface SendInboxMessageInput {
  to: string | string[]
  cc?: string[]
  subject?: string
  html?: string
  text?: string
  inReplyTo?: string
  labels?: string[]
  /** Files to send along, as base64. Of a message that was held, what is shown of its files */
  attachments?: AttachmentInput[] | AttachmentInfo[]
}

export interface Sender {
  /** Who is sending, for the audit log */
  actor: string
  /** The agent itself, with its own key. Its policy, limits and approvals then apply */
  asAgent: boolean
  /** A person approved exactly this message, so it is not held again */
  approved?: boolean
  /** Where the files of an approved message are kept. They are sent from there, and not from the request */
  filesFrom?: Owner
  /** Files that were checked already, such as those of a message that is passed on */
  files?: Attachment[]
  /** Only say whether the message could go out as it is. Nothing is sent, counted or written down */
  checkOnly?: boolean
}

type Message = typeof inboxMessages.$inferSelect
export type Hold = Extract<OutboundVerdict, { kind: 'hold' }>
type HeldInput = Omit<SendInboxMessageInput, 'attachments'> & { to: string[] }
export type SendResult =
  | { held: false; message: Message }
  | { held: true; hold: Hold; input: HeldInput; files: Attachment[] }
  /** The answer to `checkOnly`: it could go out, and this is what would be sent */
  | { held: false; message: null; input: HeldInput; files: Attachment[] }

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** Adds the organization's line about AI to a message, once. */
function withNotice<T extends { text?: string; html?: string }>(message: T, notice: string | null): T {
  if (!notice) return message
  const text = message.text && !message.text.includes(notice) ? `${message.text}\n\n${notice}` : message.text
  let html = message.html
  if (html && !html.includes(escapeHtml(notice))) {
    const line = `<p style="color:#6b7280;font-size:12px">${escapeHtml(notice)}</p>`
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${line}</body>`) : html + line
  }
  return { ...message, text, html }
}

/** Writes down a refusal for a suppressed address, a paused organization or a full day, and passes it on. */
async function refusedBySending<T>(db: DB, organizationId: string, agentId: string | undefined, actor: string, check: () => Promise<T>): Promise<T> {
  try {
    return await check()
  } catch (err) {
    if (err instanceof AppError) {
      await audit(db, organizationId, { actor, action: 'message.refused', agentId, detail: { code: err.code } })
    }
    throw err
  }
}

/**
 * Sends a message from a mailbox, or reports that a person has to approve it first. Every message an agent sends
 * goes through here, whichever endpoint it came from.
 */
export function sendInboxMessage(
  db: DB,
  config: Config,
  organizationId: string,
  inboxId: string,
  request: SendInboxMessageInput,
  sender: Sender,
): Promise<SendResult> {
  return oneAtATime(`mailbox:${inboxId}`, () => send(db, config, organizationId, inboxId, request, sender))
}

async function send(
  db: DB,
  config: Config,
  organizationId: string,
  inboxId: string,
  request: SendInboxMessageInput,
  sender: Sender,
): Promise<SendResult> {
  const [inbox] = await db
    .select()
    .from(inboxes)
    .where(inOrganization(inboxes, organizationId, eq(inboxes.id, inboxId)))
    .limit(1)
  if (!inbox) throw new NotFoundError('Inbox', inboxId)
  if (inbox.status === 'paused') throw new ValidationError('Inbox is paused')
  if (inbox.status === 'archived') throw new ValidationError('Inbox is archived')
  const [agent] = await db
    .select()
    .from(agents)
    .where(inOrganization(agents, organizationId, eq(agents.id, inbox.agentId ?? '')))
    .limit(1)
  if (agent?.status === 'paused') throw new ForbiddenError('This agent is paused', 'agent_paused')
  // The domain may have been removed since the mailbox was created
  await requireOwnDomain(db, config, organizationId, inbox.emailAddress)
  if (!request.html && !request.text) throw new ValidationError('Either html or text is required')

  let parent: Message | undefined
  if (request.inReplyTo) {
    ;[parent] = await db
      .select()
      .from(inboxMessages)
      .where(
        inOrganization(
          inboxMessages,
          organizationId,
          eq(inboxMessages.inboxId, inboxId),
          eq(inboxMessages.id, request.inReplyTo),
          eq(inboxMessages.blocked, false),
        ),
      )
      .limit(1)
    if (!parent) throw new NotFoundError('Message', request.inReplyTo)
  }
  // One line, whatever it is made of. The subject of an answer comes from the mail it answers, and a stranger can
  // write a subject that holds line breaks: in a header, those would start a header of their own
  const subject = (request.subject || (parent?.subject ? `Re: ${stripSubjectPrefix(parent.subject)}` : ''))
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 998)
  if (!subject) throw new ValidationError('Subject is required for new conversations')

  let notice: string | null = null
  if (sender.asAgent) {
    const [organization] = await db
      .select({ aiNotice: organizations.aiNotice })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1)
    notice = organization?.aiNotice ?? null
  }
  const to = Array.isArray(request.to) ? request.to : [request.to]
  // Checked before anything else is decided: a file that cannot be sent should not wait for a person either
  const { attachments: given, ...words } = request
  const files = sender.filesFrom
    ? await loadAttachments(db, organizationId, sender.filesFrom)
    : (sender.files ?? prepareAttachments(given as AttachmentInput[] | undefined))
  const input = withNotice({ ...words, to, subject }, notice)
  const everyone = [...to, ...(input.cc ?? [])]
  // Before a person is asked to approve it: a message that can never go out should not wait for a decision
  await refusedBySending(db, organizationId, agent?.id, sender.actor, () => admit(db, organizationId, everyone))

  if (agent) {
    const verdict = await judgeOutbound(
      db,
      agent,
      inboxId,
      // What can be read of the files is checked like the text: a key in a .env file is a key in the message
      { recipients: [...to, ...(input.cc ?? [])], threadId: parent?.threadId, subject, text: input.text, html: input.html, files: textOf(files) },
      sender.asAgent && !sender.approved,
    )
    if (verdict.kind === 'refuse') {
      await audit(db, organizationId, {
        actor: sender.actor, action: 'message.refused', agentId: agent.id, target: to.join(', '), detail: { code: verdict.code },
      })
      if (verdict.code === 'turn_limit') {
        await fireWebhooks(db, organizationId, 'thread.limit_reached', { agent_id: agent.id, inbox_id: inboxId, thread_id: parent?.threadId })
      }
      const type = verdict.status === 429 ? 'rate_limit_error' : verdict.status === 409 ? 'conflict' : 'permission_error'
      throw new AppError(type, verdict.message, verdict.code, verdict.status)
    }
    if (verdict.kind === 'hold') return { held: true, hold: verdict, input, files }
  }
  if (sender.checkOnly) return { held: false, message: null, input, files }

  await refusedBySending(db, organizationId, agent?.id, sender.actor, () => admit(db, organizationId, everyone, { count: true }))

  const threadId =
    parent?.threadId ??
    (await resolveThread(db, organizationId, inboxId, { subject, from: inbox.emailAddress, to, direction: 'outbound' })).threadId

  // Threading headers, so the reply lands in the same conversation in the recipient's mail client
  // Mail stored by an older version can hold ids that are not ids, and for our own messages one that nobody ever saw
  const parentMessageId = parent?.direction === 'outbound' && parent.sesMessageId ? wireMessageId(parent.sesMessageId, config.aws.region) : isMessageId(parent?.messageId) ? parent.messageId : undefined
  const references = parentMessageId ? buildReferences(parent?.references ?? [], parentMessageId) : []
  const topic = stripSubjectPrefix(subject) || subject
  const headers: Record<string, string> = {
    'Thread-Index': generateThreadIndex(parent?.headers?.['thread-index']),
    // Only for mail programs that go by it, and only when it can be written as it is
    ...(fitsHeader('Thread-Topic', topic) ? { 'Thread-Topic': topic } : {}),
  }
  if (parentMessageId) {
    headers['In-Reply-To'] = parentMessageId
    headers['References'] = referencesHeader(references)
  }

  const { messageId: sesMessageId } = await sendEmail(config, {
    from: inbox.emailAddress,
    to,
    cc: input.cc,
    subject,
    html: input.html,
    text: input.text,
    headers,
    attachments: files,
  })

  const id = generateId('inboxMessage')
  const kept = sender.filesFrom
    ? await moveAttachments(db, organizationId, sender.filesFrom, { type: 'message', id })
    : await storeAttachments(db, organizationId, { type: 'message', id }, files)
  await db.insert(inboxMessages).values({
    organizationId,
    id,
    inboxId,
    direction: 'outbound',
    from: inbox.emailAddress,
    to,
    cc: input.cc ?? null,
    subject,
    html: input.html ?? null,
    text: input.text ?? null,
    threadId,
    messageId: wireMessageId(sesMessageId, config.aws.region),
    inReplyTo: parentMessageId ?? null,
    references,
    sesMessageId,
    labels: input.labels ?? null,
    headers,
    attachments: kept.length > 0 ? kept : null,
  })
  await incrementThreadCount(db, organizationId, threadId, inbox.emailAddress)
  // An answer deals with what it answers. Another copy of the agent that waits for mail is not given it again
  if (parent?.direction === 'inbound' && !parent.takenAt) {
    await db.update(inboxMessages).set({ takenAt: new Date().toISOString(), updatedAt: parent.updatedAt }).where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, parent.id)))
  }
  await audit(db, organizationId, {
    actor: sender.actor, action: 'message.sent', agentId: agent?.id, target: to.join(', '), detail: { message: id, thread: threadId, ...(kept.length > 0 ? { attachments: kept.length } : {}) },
  })
  await fireWebhooks(db, organizationId, 'inbox.message.sent', {
    ...(agent ? { agent_id: agent.id } : {}),
    inbox_id: inboxId,
    message_id: id,
    thread_id: threadId,
  })

  const [message] = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, id)))
    .limit(1)
  return { held: false, message: message! }
}
