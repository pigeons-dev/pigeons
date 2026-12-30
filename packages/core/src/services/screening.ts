import { eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { inboxMessages, inboxes } from '../db/schema.js'
import { inOrganization, oneOf } from '../db/scope.js'
import { audit } from './audit.js'
import { presentMessage } from './inbox-service.js'
import { SUSPICIOUS } from './message-checks.js'
import { planNotice } from './slack/notices.js'
import { incrementThreadCount, resolveThread } from './threading.js'
import { fireWebhooks } from './webhook-service.js'
import { ConflictError, NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

// Mail that looks like an attempt to steer an agent can be kept from it until an operator has looked. The checks
// are rules, and rules are wrong in both directions: they miss attempts, and they stop honest mail. So holding is
// something an operator turns on for an agent, and what is held is never thrown away by itself.

type Message = typeof inboxMessages.$inferSelect

/** Why a message with these warnings would be held, or null when nothing in them is suspicious. */
export const suspicion = (warnings: string[]) => {
  const found = warnings.filter((warning) => SUSPICIOUS.has(warning))
  return found.length > 0 ? found : null
}

async function held(db: DB, organizationId: string, messageId: string, inboxId?: string): Promise<Message> {
  const [message] = await db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, messageId), inboxId ? eq(inboxMessages.inboxId, inboxId) : undefined))
    .limit(1)
  if (!message || message.review === null) throw new NotFoundError('Held message', messageId)
  return message
}

/** Takes a decision once. Two people, or two clicks, can decide at the same moment: only one finds it still waiting. */
async function decide(db: DB, message: Message, review: 'released' | 'dropped', by: string, values: Partial<Message> = {}): Promise<Message> {
  const [decided] = await db
    .update(inboxMessages)
    .set({ review, reviewedAt: new Date().toISOString(), reviewedBy: by, ...values })
    .where(inOrganization(inboxMessages, message.organizationId, eq(inboxMessages.id, message.id), eq(inboxMessages.review, 'pending')))
    .returning()
  if (!decided) {
    const now = await held(db, message.organizationId, message.id)
    throw new ConflictError(`This message was already ${now.review}`, 'review_closed')
  }
  return decided
}

const agentOf = async (db: DB, message: Message) =>
  (await db.select({ agentId: inboxes.agentId }).from(inboxes).where(inOrganization(inboxes, message.organizationId, eq(inboxes.id, message.inboxId))).limit(1))[0]?.agentId ?? null

/** Gives a held message to the agent, as if it had just arrived. */
export async function releaseMessage(db: DB, organizationId: string, messageId: string, by: string, inboxId?: string) {
  const message = await held(db, organizationId, messageId, inboxId)
  // The decision comes first: of two people who release at the same moment, only one goes on from here
  // New to the agent from this moment, whoever looked at it before
  await decide(db, message, 'released', by, { blocked: false, takenAt: null })
  // Held mail joined no conversation. It does now
  const { threadId } = await resolveThread(db, organizationId, message.inboxId, {
    inReplyTo: message.inReplyTo ?? undefined,
    references: message.references ?? undefined,
    subject: message.subject ?? undefined,
    from: message.from,
    to: message.to,
  })
  const [released] = await db.update(inboxMessages).set({ threadId }).where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, message.id))).returning()
  await incrementThreadCount(db, organizationId, threadId, message.from)
  const agentId = await agentOf(db, message)
  await audit(db, organizationId, { actor: by, action: 'message.released', agentId, target: message.from, detail: { message: message.id } })
  const event = { ...(agentId ? { agent_id: agentId } : {}), inbox_id: message.inboxId, message_id: message.id, thread_id: threadId }
  await fireWebhooks(db, organizationId, 'message.released', event)
  await fireWebhooks(db, organizationId, 'inbox.message.received', event)
  if (agentId) await planNotice(db, organizationId, agentId, 'email', message.id)
  return presentMessage(released)
}

/** Decides that the agent never sees a held message. It stays readable for the operator. */
export async function dropMessage(db: DB, organizationId: string, messageId: string, by: string, inboxId?: string) {
  const message = await held(db, organizationId, messageId, inboxId)
  const dropped = await decide(db, message, 'dropped', by)
  await audit(db, organizationId, { actor: by, action: 'message.dropped', agentId: await agentOf(db, message), target: message.from, detail: { message: message.id } })
  return presentMessage(dropped)
}

/** Held messages that nobody was told about yet, oldest first. */
export const unannounced = (db: DB, organizationId: string) =>
  db
    .select()
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.review, 'pending'), isNull(inboxMessages.reviewNotifiedAt)))
    .orderBy(inboxMessages.createdAt)
    .limit(50)

export const heldMessages = (db: DB, organizationId: string, ids: string[]) =>
  ids.length === 0
    ? Promise.resolve([] as Message[])
    : db
        .select()
        .from(inboxMessages)
        .where(inOrganization(inboxMessages, organizationId, oneOf(inboxMessages.id, ids), isNotNull(inboxMessages.review)))
        .orderBy(inboxMessages.createdAt)
