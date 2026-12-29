import { count, desc, eq } from 'drizzle-orm'
import { apiKeys, jobs, scheduledMessages, type HeldMessage } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { holdMessage } from './approvals.js'
import { requireRoomForWaitingFiles, storeAttachments } from './attachments.js'
import { audit } from './audit.js'
import { sendInboxMessage, type SendInboxMessageInput, type Sender } from './inbox-sender.js'
import { getInbox } from './inbox-service.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { AppError, ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import { logError } from '../utils/log.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

// A message from a mailbox that goes out later. It is checked twice: when it is accepted, so that the agent hears
// at once what cannot be sent, and when its time has come, because by then a rule may have changed, the address
// may have bounced, or the organization may be paused.

type Scheduled = typeof scheduledMessages.$inferSelect

/** How far ahead a message can be set */
export const MAX_AHEAD_DAYS = 30
/** Messages of one mailbox that wait for their time */
const MAX_WAITING = 100

const present = ({ actor: _actor, asAgent: _asAgent, organizationId: _organizationId, ...shown }: Scheduled) => shown

/**
 * Accepts a message for a later time. Only a message that could go out now is accepted: one that would need a
 * person's approval is refused with `approval_needed`, because nobody is there to ask when its time comes.
 */
export async function scheduleMessage(
  db: DB,
  config: Config,
  organizationId: string,
  inboxId: string,
  agentId: string | null,
  request: SendInboxMessageInput,
  scheduledAt: string,
  sender: Pick<Sender, 'actor' | 'asAgent'>,
) {
  const at = new Date(scheduledAt)
  if (at.getTime() <= Date.now()) throw new ValidationError('scheduledAt must be in the future. Leave it out to send now', 'invalid_schedule')
  if (at.getTime() > Date.now() + MAX_AHEAD_DAYS * 24 * 3_600_000) throw new ValidationError(`A message can be scheduled up to ${MAX_AHEAD_DAYS} days ahead`, 'invalid_schedule')

  const [{ waiting }] = await db
    .select({ waiting: count() })
    .from(scheduledMessages)
    .where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.inboxId, inboxId), eq(scheduledMessages.status, 'scheduled')))
  if (waiting >= MAX_WAITING) throw new AppError('rate_limit_error', `${waiting} messages of this mailbox already wait for their time. Cancel some, or wait`, 'too_many_scheduled', 429)

  const checked = await sendInboxMessage(db, config, organizationId, inboxId, request, { ...sender, checkOnly: true })
  if (checked.held) {
    throw new UnprocessableError(
      'This message would need the approval of a person, and nobody can be asked when its time comes. Send it now to have it approved, and schedule messages to people the agent may already write to',
      'approval_needed',
    )
  }
  if (checked.message) throw new Error('A check sent a message')

  const others = await db
    .select({ id: scheduledMessages.id })
    .from(scheduledMessages)
    .where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.inboxId, inboxId), eq(scheduledMessages.status, 'scheduled')))
  await requireRoomForWaitingFiles(db, organizationId, { type: 'scheduled', ids: others.map((other) => other.id) }, checked.files)

  const id = generateId('scheduledMessage')
  const kept = await storeAttachments(db, organizationId, { type: 'scheduled', id }, checked.files)
  const message: HeldMessage = kept.length > 0 ? { ...checked.input, attachments: kept } : checked.input
  const when = at.toISOString()
  await db.insert(scheduledMessages).values({ id, organizationId, inboxId, agentId, message, scheduledAt: when, actor: sender.actor, asAgent: sender.asAgent })
  await db.insert(jobs).values({ id: generateId('job'), organizationId, type: 'message.send_scheduled', payload: { scheduledId: id }, runAt: when })
  await audit(db, organizationId, { actor: sender.actor, action: 'message.scheduled', agentId: agentId ?? undefined, target: message.to.join(', '), detail: { scheduled: id, at: when } })
  return present((await find(db, organizationId, inboxId, id))!)
}

async function find(db: DB, organizationId: string, inboxId: string, id: string): Promise<Scheduled | undefined> {
  const [row] = await db
    .select()
    .from(scheduledMessages)
    .where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.inboxId, inboxId), eq(scheduledMessages.id, id)))
    .limit(1)
  return row
}

export async function getScheduled(db: DB, organizationId: string, inboxId: string, id: string) {
  const row = await find(db, organizationId, inboxId, id)
  if (!row) throw new NotFoundError('Scheduled message', id)
  return present(row)
}

export async function listScheduled(db: DB, organizationId: string, inboxId: string, opts: { limit?: unknown; cursor?: string; status?: string } = {}) {
  // A mailbox of another organization does not exist here, also when the list would be empty anyway
  await getInbox(db, organizationId, inboxId)
  const limit = pageSize(opts.limit)
  const statuses = ['scheduled', 'sent', 'held', 'canceled', 'failed'] as const
  if (opts.status && !statuses.includes(opts.status as Scheduled['status'])) throw new ValidationError(`Invalid status: ${opts.status}`)
  const rows = await db
    .select()
    .from(scheduledMessages)
    .where(
      inOrganization(
        scheduledMessages,
        organizationId,
        eq(scheduledMessages.inboxId, inboxId),
        opts.status ? eq(scheduledMessages.status, opts.status as Scheduled['status']) : undefined,
        afterCursor(scheduledMessages, opts.cursor),
      ),
    )
    .orderBy(desc(scheduledMessages.createdAt), desc(scheduledMessages.id))
    .limit(limit + 1)
  const data = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data: data.map(present), has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

/** Takes a message back before its time. One that has gone, or is going at this moment, cannot be taken back. */
export async function cancelScheduled(db: DB, organizationId: string, inboxId: string, id: string, actor: string) {
  await getScheduled(db, organizationId, inboxId, id)
  const [canceled] = await db
    .update(scheduledMessages)
    .set({ status: 'canceled' })
    .where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.id, id), eq(scheduledMessages.status, 'scheduled')))
    .returning()
  if (!canceled) throw new ConflictError('This message is no longer waiting, so it cannot be canceled', 'not_scheduled')
  await audit(db, organizationId, { actor, action: 'message.schedule_canceled', agentId: canceled.agentId ?? undefined, target: canceled.message.to.join(', '), detail: { scheduled: id } })
  return present(canceled)
}

/** The time of a message has come. Called by the job that was set for that moment. */
export async function sendScheduled(db: DB, config: Config, scheduledId: string): Promise<void> {
  // cross-organization: the job names the message, and everything after this stays in its organization
  const [row] = await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, scheduledId)).limit(1)
  if (!row) return
  const { organizationId } = row
  // Taken for sending in one step, so that a job that runs twice sends once, and a cancel that comes now is too late
  const [taken] = await db
    .update(scheduledMessages)
    .set({ status: 'failed', error: 'interrupted' })
    .where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.status, 'scheduled')))
    .returning()
  if (!taken) return
  const settle = (values: Partial<Scheduled>) =>
    db.update(scheduledMessages).set({ error: null, ...values }).where(inOrganization(scheduledMessages, organizationId, eq(scheduledMessages.id, scheduledId)))

  const filesFrom = row.message.attachments?.length ? { type: 'scheduled' as const, id: row.id } : undefined
  try {
    // It goes out in the name of the key that set it. A key that was revoked since, or has run out, sends nothing
    // any more: giving up a key has to stop what was done with it
    const [, keyId] = /^key:(.+)$/.exec(row.actor) ?? []
    const [key] = keyId ? await db.select({ expiresAt: apiKeys.expiresAt }).from(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.id, keyId))).limit(1) : []
    if (!key || (key.expiresAt && new Date(key.expiresAt) < new Date())) {
      throw new AppError('authentication_error', 'The key that scheduled this message is no longer valid', 'key_revoked', 401)
    }

    // The whole check again, as if the message were sent now by whoever scheduled it
    const result = await sendInboxMessage(db, config, organizationId, row.inboxId, row.message, { actor: row.actor, asAgent: row.asAgent, filesFrom })
    if (!result.held) {
      await settle({ status: 'sent', messageId: result.message!.id })
      return
    }
    // The rules changed while it waited, and now ask for a person. It waits for one, like any held message
    if (!row.agentId) throw new ValidationError('Only messages sent with an agent key can be held', 'approval_needed')
    const approval = await holdMessage(db, organizationId, { agentId: row.agentId, inboxId: row.inboxId, hold: result.hold, input: result.input, files: result.files, actor: row.actor })
    await settle({ status: 'held', approvalId: approval.id })
  } catch (err) {
    if (err instanceof AppError) {
      await settle({ status: 'failed', error: err.code })
      return
    }
    // Something else went wrong, such as SES not answering. The message stays marked as cut off, and says so
    logError('A scheduled message could not be sent', err)
    await settle({ status: 'failed', error: 'send_failed' })
  }
}
