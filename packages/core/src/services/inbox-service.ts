import { pageSize } from '../utils/cursor.js'
import { eq, desc, getTableColumns, gt, lt, inArray, isNull, sql } from 'drizzle-orm'
import { agents, inboxes, inboxMessages, threads } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { handleForAddress } from './agent-service.js'
import { noteClaim, type Claim } from './claims.js'
import { requireOwnDomain } from './domain-policy.js'
import { syncInboxWebhook } from './webhook-service.js'
import { isUniqueViolation } from '../utils/db-errors.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ConflictError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

type InboxMessageRow = typeof inboxMessages.$inferSelect
import type { Config } from '../config.js'

export interface CreateInboxInput {
  name: string
  emailAddress: string
  description?: string
  webhookUrl?: string
  metadata?: Record<string, unknown>
  labels?: string[]
}

export interface UpdateInboxInput {
  name?: string
  description?: string
  webhookUrl?: string | null
  metadata?: Record<string, unknown>
  labels?: string[]
  autoReplyEnabled?: boolean
}

/** Creates a mailbox and the agent it belongs to. */
export async function createInbox(db: DB, config: Config, organizationId: string, input: CreateInboxInput) {
  await requireOwnDomain(db, config, organizationId, input.emailAddress)

  const taken = () => new ConflictError(`Inbox with address '${input.emailAddress}' already exists`)
  const [existing] = await db
    .select({ id: inboxes.id })
    .from(inboxes)
    // cross-organization: an address receives mail for one mailbox on the whole server
    .where(eq(inboxes.emailAddress, input.emailAddress))
    .limit(1)
  if (existing) throw taken()

  const id = generateId('inbox')
  // Two inboxes created at the same moment can pick the same handle. The unique index refuses one, which tries again.
  for (let attempt = 0; ; attempt++) {
    const agentId = generateId('agent')
    try {
      await db.batch([
        db.insert(agents).values({
          id: agentId,
          organizationId,
          handle: await handleForAddress(db, organizationId, input.emailAddress),
          name: input.name,
          description: input.description ?? null,
          labels: input.labels ?? null,
        }),
        db.insert(inboxes).values({
          id,
          organizationId,
          agentId,
          name: input.name,
          emailAddress: input.emailAddress,
          description: input.description ?? null,
          webhookUrl: input.webhookUrl ?? null,
          metadata: input.metadata ?? null,
          labels: input.labels ?? null,
        }),
      ])
      break
    } catch (err) {
      if (isUniqueViolation(err, 'inboxes.email_address')) throw taken()
      if (!isUniqueViolation(err, 'agents.handle') || attempt >= 5) throw err
    }
  }

  return getInbox(db, organizationId, id)
}

export async function getInbox(db: DB, organizationId: string, id: string) {
  const [inbox] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!inbox) throw new NotFoundError('Inbox', id)
  return inbox
}

export async function listInboxes(
  db: DB,
  organizationId: string,
  opts: { limit?: number; cursor?: string; status?: string; labels?: string[]; ids?: string[] } = {},
) {
  const limit = pageSize(opts.limit)
  const conditions = []

  if (opts.ids) conditions.push(inArray(inboxes.id, opts.ids))

  if (opts.cursor) conditions.push(lt(inboxes.createdAt, opts.cursor))
  if (opts.status) conditions.push(eq(inboxes.status, opts.status as 'active' | 'paused' | 'archived'))

  let data = await db
    .select()
    .from(inboxes)
    .where(inOrganization(inboxes, organizationId, ...conditions))
    .orderBy(desc(inboxes.createdAt))
    .limit(limit + 1)

  if (opts.labels?.length) {
    data = data.filter((i) => opts.labels!.every((label) => i.labels?.includes(label)))
  }

  const hasMore = data.length > limit
  if (hasMore) data.pop()

  return {
    data,
    has_more: hasMore,
    next_cursor: hasMore ? data[data.length - 1].createdAt : null,
  }
}

export async function updateInbox(db: DB, organizationId: string, id: string, input: UpdateInboxInput) {
  const [existing] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Inbox', id)

  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) updates.name = input.name
  if (input.description !== undefined) updates.description = input.description
  if (input.webhookUrl !== undefined) updates.webhookUrl = input.webhookUrl
  if (input.metadata !== undefined) updates.metadata = input.metadata
  if (input.labels !== undefined) updates.labels = input.labels
  if (input.autoReplyEnabled !== undefined) updates.autoReplyEnabled = input.autoReplyEnabled

  await db.update(inboxes).set(updates).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id)))

  const [updated] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  return updated!
}

export async function deleteInbox(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Inbox', id)

  await db
    .update(inboxes)
    .set({ status: 'archived' as const, catchAll: false, agentId: null, webhookUrl: null })
    .where(inOrganization(inboxes, organizationId, eq(inboxes.id, id)))

  await syncInboxWebhook(db, organizationId, existing, null)

  return { id, deleted: true }
}

export async function pauseInbox(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Inbox', id)
  if (existing.status === 'archived') throw new ValidationError('Cannot pause an archived inbox')

  await db
    .update(inboxes)
    .set({ status: 'paused' as const })
    .where(inOrganization(inboxes, organizationId, eq(inboxes.id, id)))

  const [updated] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  return updated!
}

export async function resumeInbox(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Inbox', id)
  if (existing.status !== 'paused') throw new ValidationError('Inbox is not paused')

  await db
    .update(inboxes)
    .set({ status: 'active' as const })
    .where(inOrganization(inboxes, organizationId, eq(inboxes.id, id)))

  const [updated] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  return updated!
}

export async function setCatchAll(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Inbox', id)

  await db.update(inboxes).set({ catchAll: false }).where(inOrganization(inboxes, organizationId, eq(inboxes.catchAll, true)))
  await db.update(inboxes).set({ catchAll: true }).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id)))

  const [updated] = await db.select().from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, id))).limit(1)
  return updated!
}

/** Where the raw message is stored is about the operator's bucket, so it stays on the server. */
export function presentMessage<T extends { rawMimePath: string | null; reviewedBy?: string | null; reviewNotifiedAt?: string | null }>({
  rawMimePath: _rawMimePath,
  // Who looked at held mail is in the audit log. Here it would tell an agent who its approver is
  reviewedBy: _reviewedBy,
  reviewNotifiedAt: _reviewNotifiedAt,
  ...message
}: T) {
  const { attachments } = message as { attachments?: Array<{ id?: string; filename: string; contentType: string; size: number }> | null }
  if (!attachments) return message
  // A received file is found by its place in the list. Where the original lies in the bucket is nobody's business
  return { ...message, attachments: attachments.map(({ id, filename, contentType, size }, at) => ({ id: id ?? String(at), filename, contentType, size })) }
}

/** Longest search, and most words in one: enough for any question, and too little to keep the index busy */
const MAX_SEARCH = 500
const MAX_WORDS = 10

/**
 * A search as the index is asked for it. Every word has to be in the message. Words in "quotes" have to stand
 * together, and a word that ends in * may go on, as in invoic*. Whatever else the text holds is taken as letters to
 * look for and never as a command to the index: each word is handed over in quotes of its own.
 */
export function searchExpression(inboxId: string, q: string): string | null {
  const words: string[] = []
  for (const [, together, single] of q.slice(0, MAX_SEARCH).matchAll(/"([^"]*)"|(\S+)/g)) {
    const goesOn = together === undefined && /[\p{L}\p{N}]{3,}\*$/u.test(single)
    // Without what ends a quote, and without characters that are no text at all: one of those ends the question
    // for the index in the middle
    const text = (together ?? single).replace(/[\u0000-\u001f\u007f"*]/g, ' ').trim()
    // Something of only signs has no word in it, and would be an error to ask for
    if (!/[\p{L}\p{N}]/u.test(text)) continue
    words.push(`"${text}"${goesOn ? ' *' : ''}`)
    if (words.length === MAX_WORDS) break
  }
  return words.length > 0 ? `inbox : "${inboxId.replace(/[^A-Za-z0-9_]/g, '')}" AND ${words.join(' AND ')}` : null
}

export async function listMessages(
  db: DB,
  organizationId: string,
  inboxId: string,
  opts: {
    limit?: number
    cursor?: string
    direction?: string
    threadId?: string
    labels?: string[]
    blocked?: boolean
    held?: boolean
    /** Words to look for in subject, text, addresses and file names */
    q?: string
    /** Only mail whose sender holds this text: an address, or a part of one such as a domain */
    from?: string
    /** Only mail that arrived or was sent after, or before, this time */
    after?: string
    before?: string
    /** Only received mail that no agent has taken yet */
    fresh?: boolean
    /** Only mail of these trust labels */
    trust?: string[]
    automatic?: boolean
    /** Wait this long for something to list, 30 seconds at most. `closed` tells that the caller is gone */
    waitSeconds?: number
    closed?: () => boolean
  } = {},
) {
  await getInbox(db, organizationId, inboxId)

  const limit = pageSize(opts.limit)
  const conditions = [eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.blocked, opts.blocked ?? false)]

  if (opts.cursor) conditions.push(lt(inboxMessages.createdAt, opts.cursor))
  if (opts.direction) conditions.push(eq(inboxMessages.direction, opts.direction as 'inbound' | 'outbound'))
  if (opts.threadId) conditions.push(eq(inboxMessages.threadId, opts.threadId))
  if (opts.held) conditions.push(eq(inboxMessages.review, 'pending'))
  if (opts.q !== undefined) {
    const words = searchExpression(inboxId, opts.q)
    if (!words) throw new ValidationError('Give at least one word to search for', 'empty_search')
    // The index answers for this mailbox only: the mailbox is one of the things it is asked for. What it finds
    // still passes every other condition here, so mail that is kept from an agent is not found by it
    conditions.push(
      sql`${inboxMessages.id} in (select d.message_id from message_search join message_search_docs d on d.doc = message_search.rowid where message_search match ${words})`,
    )
  }
  if (opts.from) conditions.push(sql`instr(lower(${inboxMessages.from}), ${opts.from.trim().toLowerCase()}) > 0`)
  if (opts.after) conditions.push(gt(inboxMessages.createdAt, opts.after))
  if (opts.before) conditions.push(lt(inboxMessages.createdAt, opts.before))
  if (opts.fresh) conditions.push(eq(inboxMessages.direction, 'inbound'), isNull(inboxMessages.takenAt))
  if (opts.trust?.length) conditions.push(inArray(inboxMessages.trust, opts.trust as Array<NonNullable<InboxMessageRow['trust']>>))
  if (opts.automatic !== undefined) conditions.push(eq(inboxMessages.automatic, opts.automatic))

  const read = async () => {
    const rows = await db
      .select()
      .from(inboxMessages)
      .where(inOrganization(inboxMessages, organizationId, ...conditions))
      .orderBy(desc(inboxMessages.createdAt))
      .limit(limit + 1)
    return opts.labels?.length ? rows.filter((m) => opts.labels!.every((label) => m.labels?.includes(label))) : rows
  }
  // The same way tasks and Slack messages are waited for: asked again twice a second, until there is something,
  // the time is up or the caller has gone
  const until = Date.now() + Math.min(opts.waitSeconds ?? 0, 30) * 1000
  let data = await read()
  while (data.length === 0 && Date.now() < until && !opts.closed?.()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, until - Date.now())))
    data = await read()
  }

  const hasMore = data.length > limit
  if (hasMore) data.pop()

  return {
    data: data.map(presentMessage),
    has_more: hasMore,
    next_cursor: hasMore ? data[data.length - 1].createdAt : null,
  }
}

export async function getMessage(db: DB, organizationId: string, inboxId: string, messageId: string, opts: { includeBlocked?: boolean } = {}) {
  await getInbox(db, organizationId, inboxId)

  const [message] = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.id, messageId), opts.includeBlocked ? undefined : eq(inboxMessages.blocked, false)))
    .limit(1)

  if (!message) throw new NotFoundError('Message', messageId)
  return presentMessage(message)
}

/**
 * Takes a received message, so that of several copies of an agent only one deals with it. A message that was
 * answered is taken as well. Mail that is kept from the agent cannot be taken by it.
 */
export async function takeMessage(db: DB, organizationId: string, inboxId: string, messageId: string, opts: { includeBlocked?: boolean; claim?: Claim } = {}) {
  const message = await getMessage(db, organizationId, inboxId, messageId, opts)
  if (opts.claim?.held) return message
  if (message.direction !== 'inbound') throw new ValidationError('Only a received message can be taken')
  const take = db
    .update(inboxMessages)
    .set({ takenAt: new Date().toISOString(), updatedAt: sql`${inboxMessages.updatedAt}` })
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, messageId), isNull(inboxMessages.takenAt)))
    .returning()
  const [[taken]] = await db.batch(opts.claim ? [take, noteClaim(db, organizationId, opts.claim)] : [take])
  if (!taken) throw new ConflictError('This message was already taken', 'message_taken')
  return presentMessage(taken)
}

/** A conversation without what only the server uses */
const { subjectKey: _, ...SHOWN } = getTableColumns(threads)

export async function listThreads(
  db: DB,
  organizationId: string,
  inboxId: string,
  opts: { limit?: number; cursor?: string; status?: string } = {},
) {
  await getInbox(db, organizationId, inboxId)

  const limit = pageSize(opts.limit)
  const conditions = [eq(threads.inboxId, inboxId)]

  if (opts.cursor) conditions.push(lt(threads.lastMessageAt, opts.cursor))
  if (opts.status) conditions.push(eq(threads.status, opts.status as 'open' | 'closed' | 'snoozed'))

  const data = await db
    .select(SHOWN)
    .from(threads)
    .where(inOrganization(threads, organizationId, ...conditions))
    .orderBy(desc(threads.lastMessageAt))
    .limit(limit + 1)

  const hasMore = data.length > limit
  if (hasMore) data.pop()

  return {
    data,
    has_more: hasMore,
    next_cursor: hasMore ? data[data.length - 1].lastMessageAt : null,
  }
}

export async function getThread(db: DB, organizationId: string, inboxId: string, threadId: string) {
  await getInbox(db, organizationId, inboxId)

  const [thread] = await db
    .select(SHOWN)
    .from(threads)
    .where(inOrganization(threads, organizationId, eq(threads.inboxId, inboxId), eq(threads.id, threadId)))
    .limit(1)

  if (!thread) throw new NotFoundError('Thread', threadId)

  const messages = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.threadId, threadId)))
    .orderBy(inboxMessages.createdAt)

  return { ...thread, messages: messages.map(presentMessage) }
}

export async function updateThread(
  db: DB,
  organizationId: string,
  inboxId: string,
  threadId: string,
  input: { status?: string; metadata?: Record<string, unknown> },
) {
  await getInbox(db, organizationId, inboxId)

  const [existing] = await db
    .select(SHOWN)
    .from(threads)
    .where(inOrganization(threads, organizationId, eq(threads.inboxId, inboxId), eq(threads.id, threadId)))
    .limit(1)

  if (!existing) throw new NotFoundError('Thread', threadId)

  const updates: Record<string, unknown> = {}
  if (input.status !== undefined) updates.status = input.status
  if (input.metadata !== undefined) updates.metadata = input.metadata

  await db.update(threads).set(updates).where(inOrganization(threads, organizationId, eq(threads.id, threadId)))

  const [updated] = await db.select(SHOWN).from(threads).where(inOrganization(threads, organizationId, eq(threads.id, threadId))).limit(1)
  return updated!
}
