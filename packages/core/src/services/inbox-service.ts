import { pageSize } from '../utils/cursor.js'
import { eq, desc, lt, inArray } from 'drizzle-orm'
import { agents, inboxes, inboxMessages, threads } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { handleForAddress } from './agent-service.js'
import { requireOwnDomain } from './domain-policy.js'
import { syncInboxWebhook } from './webhook-service.js'
import { isUniqueViolation } from '../utils/db-errors.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ConflictError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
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

export async function listMessages(
  db: DB,
  organizationId: string,
  inboxId: string,
  opts: { limit?: number; cursor?: string; direction?: string; threadId?: string; labels?: string[]; blocked?: boolean; held?: boolean } = {},
) {
  await getInbox(db, organizationId, inboxId)

  const limit = pageSize(opts.limit)
  const conditions = [eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.blocked, opts.blocked ?? false)]

  if (opts.cursor) conditions.push(lt(inboxMessages.createdAt, opts.cursor))
  if (opts.direction) conditions.push(eq(inboxMessages.direction, opts.direction as 'inbound' | 'outbound'))
  if (opts.threadId) conditions.push(eq(inboxMessages.threadId, opts.threadId))
  if (opts.held) conditions.push(eq(inboxMessages.review, 'pending'))

  let data = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, ...conditions))
    .orderBy(desc(inboxMessages.createdAt))
    .limit(limit + 1)

  if (opts.labels?.length) {
    data = data.filter((m) => opts.labels!.every((label) => m.labels?.includes(label)))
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
    .select()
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
    .select()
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
    .select()
    .from(threads)
    .where(inOrganization(threads, organizationId, eq(threads.inboxId, inboxId), eq(threads.id, threadId)))
    .limit(1)

  if (!existing) throw new NotFoundError('Thread', threadId)

  const updates: Record<string, unknown> = {}
  if (input.status !== undefined) updates.status = input.status
  if (input.metadata !== undefined) updates.metadata = input.metadata

  await db.update(threads).set(updates).where(inOrganization(threads, organizationId, eq(threads.id, threadId)))

  const [updated] = await db.select().from(threads).where(inOrganization(threads, organizationId, eq(threads.id, threadId))).limit(1)
  return updated!
}
