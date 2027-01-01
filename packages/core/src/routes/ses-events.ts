import { Router } from 'express'
import { and, eq, notInArray, sql, type SQL } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, contacts, emails, inboxMessages, inboxes } from '../db/schema.js'
import { inOrganization, oneOf } from '../db/scope.js'
import { countEmail } from '../services/counters.js'
import { recordFeedback } from '../services/sending.js'
import { fireWebhooks } from '../services/webhook-service.js'
import { isMultiTenant } from '../services/domain-policy.js'
import { createSnsVerifier, SnsRejectedError, type SnsMessage } from '../services/sns.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

export function createSesEventRoutes(db: DB, config: Config): Router {
  const router = Router()
  const sns = createSnsVerifier(config)

  router.post('/events', async (req, res, next) => {
    try {
      let message: SnsMessage
      try {
        message = await sns.verify(req.body)
        if (message.Type === 'SubscriptionConfirmation') {
          await sns.confirmSubscription(message)
          return res.json({ confirmed: true })
        }
      } catch (err) {
        if (!(err instanceof SnsRejectedError)) throw err
        res.status(403).json({ error: err.message })
        return
      }

      if (message.Type !== 'Notification') {
        return res.json({ skipped: true })
      }

      const payload = JSON.parse(message.Message as string)
      const eventType = payload.eventType ?? payload.notificationType

      switch (eventType) {
        case 'Delivery':
          await handleDelivery(db, config, payload)
          break
        case 'Bounce':
          await handleBounce(db, config, payload)
          break
        case 'Complaint':
          await handleComplaint(db, config, payload)
          break
        default:
          break
      }

      res.json({ processed: eventType })
    } catch (err) {
      next(err)
    }
  })

  return router
}

/**
 * Whose message an SES event is about: an email sent with the API, a campaign or a sequence, or a message sent
 * from a mailbox. With a single organization every event is that organization's.
 */
async function findSent(db: DB, config: Config, sesMessageId: string | undefined): Promise<Sent | null> {
  if (sesMessageId) {
    const [email] = await db
      .select({ id: emails.id, organizationId: emails.organizationId, tags: emails.tags })
      .from(emails)
      // cross-organization: SES reports only its own message id, which is unique
      .where(eq(emails.sesMessageId, sesMessageId))
      .limit(1)
    if (email) return { organizationId: email.organizationId, emailId: email.id, tags: email.tags, message: null }

    const [message] = await db
      .select({ id: inboxMessages.id, organizationId: inboxMessages.organizationId, inboxId: inboxMessages.inboxId, threadId: inboxMessages.threadId, deliveryStatus: inboxMessages.deliveryStatus, failedRecipients: inboxMessages.failedRecipients })
      .from(inboxMessages)
      // cross-organization: the same lookup for messages sent from a mailbox
      .where(and(eq(inboxMessages.sesMessageId, sesMessageId), eq(inboxMessages.direction, 'outbound')))
      .limit(1)
    if (message) return { organizationId: message.organizationId, emailId: null, tags: null, message }
  }
  return isMultiTenant(config) ? null : { organizationId: DEFAULT_ORGANIZATION_ID, emailId: null, tags: null, message: null }
}

const SENT_STATUSES = ['delivered', 'bounced', 'complained'] as const
type SentStatus = (typeof SENT_STATUSES)[number]

interface Sent {
  organizationId: string
  emailId: string | null
  /** Says which campaign or sequence an email is part of */
  tags: string[] | null
  /** Set for a message that an agent or an operator sent from a mailbox */
  message: { id: string; inboxId: string; threadId: string | null; deliveryStatus: SentStatus | null; failedRecipients: string[] | null } | null
}

/** A later report never makes a message look better than an earlier one: delivered to one recipient does not undo a bounce for another. */
const WORSE: Record<SentStatus, number> = { delivered: 0, bounced: 1, complained: 2 }

async function setStatus(db: DB, sent: Sent, status: SentStatus, detail: Record<string, unknown>, failed: string[] = []) {
  if (sent.emailId) {
    // The same report can arrive twice, and an older one late. It is counted when it says something new
    const known = SENT_STATUSES.filter((other) => WORSE[other] >= WORSE[status])
    const update = db
      .update(emails)
      .set({ status })
      .where(inOrganization(emails, sent.organizationId, eq(emails.id, sent.emailId), notInArray(emails.status, known)))
    await db.batch([update, ...countEmail(db, sent.organizationId, sent.tags, status, { ifChanged: true })])
    await fireWebhooks(db, sent.organizationId, `email.${status}`, { email_id: sent.emailId, ...detail })
  }
  const { message } = sent
  if (!message) return
  const failedRecipients = [...new Set([...(message.failedRecipients ?? []), ...failed.map((address) => address.toLowerCase())])]
  const kept = message.deliveryStatus && WORSE[message.deliveryStatus] > WORSE[status] ? message.deliveryStatus : status
  await db
    .update(inboxMessages)
    .set({ deliveryStatus: kept, deliveryUpdatedAt: new Date().toISOString(), failedRecipients: failedRecipients.length > 0 ? failedRecipients : null, updatedAt: sql`${inboxMessages.updatedAt}` })
    .where(inOrganization(inboxMessages, sent.organizationId, eq(inboxMessages.id, message.id)))
  const [inbox] = await db.select({ agentId: inboxes.agentId }).from(inboxes).where(inOrganization(inboxes, sent.organizationId, eq(inboxes.id, message.inboxId))).limit(1)
  await fireWebhooks(db, sent.organizationId, `inbox.message.${status}`, {
    ...(inbox?.agentId ? { agent_id: inbox.agentId } : {}),
    inbox_id: message.inboxId,
    message_id: message.id,
    ...(message.threadId ? { thread_id: message.threadId } : {}),
    ...(failed.length > 0 ? { recipients: failed } : {}),
    ...detail,
  })
}

/** A contact is stored the way it was typed, and SES reports the address the way it was sent to */
async function withAddress(db: DB, organizationId: string, address: string): Promise<SQL> {
  // Looked up first: SQLite does not use the index on lower(email) for an update
  const found = await db.select({ id: contacts.id }).from(contacts).where(inOrganization(contacts, organizationId, sql`lower(${contacts.email}) = ${address.toLowerCase()}`))
  return oneOf(contacts.id, found.map(({ id }) => id))
}

/** With one organization, a report about a message nobody here sent still arrives: another program uses the same AWS account */
const isOurs = (sent: Sent) => sent.emailId !== null || sent.message !== null

const addressesOf = (recipients: Array<{ emailAddress?: string }> | undefined) =>
  (recipients ?? []).map(({ emailAddress }) => emailAddress).filter((address): address is string => typeof address === 'string' && address.includes('@'))

async function handleDelivery(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (sent) await setStatus(db, sent, 'delivered', { delivered_at: payload.delivery?.timestamp })
}

async function handleBounce(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (!sent) return
  const bounce = payload.bounce
  const recipients = addressesOf(bounce?.bouncedRecipients)
  await setStatus(db, sent, 'bounced', { bounce_type: bounce?.bounceType, bounced_at: bounce?.timestamp }, recipients)

  // A mailbox that is full today may work tomorrow. Only an address that does not exist is given up
  if (bounce?.bounceType !== 'Permanent') return
  for (const address of recipients) {
    await db
      .update(contacts)
      .set({ bounced: true, bouncedAt: new Date().toISOString() })
      .where(inOrganization(contacts, sent.organizationId, await withAddress(db, sent.organizationId, address)))
  }
  await recordFeedback(db, config, sent.organizationId, 'bounce', recipients, typeof bounce?.bounceSubType === 'string' ? bounce.bounceSubType : null, isOurs(sent))
}

async function handleComplaint(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (!sent) return
  const recipients = addressesOf(payload.complaint?.complainedRecipients)
  await setStatus(db, sent, 'complained', { complained_at: payload.complaint?.timestamp }, recipients)

  for (const address of recipients) {
    const now = new Date().toISOString()
    await db
      .update(contacts)
      .set({ unsubscribed: true, unsubscribedAt: now, complained: true, complainedAt: now })
      .where(inOrganization(contacts, sent.organizationId, await withAddress(db, sent.organizationId, address)))
  }
  await recordFeedback(db, config, sent.organizationId, 'complaint', recipients, typeof payload.complaint?.complaintFeedbackType === 'string' ? payload.complaint.complaintFeedbackType : null, isOurs(sent))
}
