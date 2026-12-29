import { Router } from 'express'
import { and, eq } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, contacts, emails, inboxMessages } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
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
async function findSent(db: DB, config: Config, sesMessageId: string | undefined) {
  if (sesMessageId) {
    const [email] = await db
      .select({ id: emails.id, organizationId: emails.organizationId })
      .from(emails)
      // cross-organization: SES reports only its own message id, which is unique
      .where(eq(emails.sesMessageId, sesMessageId))
      .limit(1)
    if (email) return { organizationId: email.organizationId, emailId: email.id }

    const [message] = await db
      .select({ organizationId: inboxMessages.organizationId })
      .from(inboxMessages)
      // cross-organization: the same lookup for messages sent from a mailbox
      .where(and(eq(inboxMessages.sesMessageId, sesMessageId), eq(inboxMessages.direction, 'outbound')))
      .limit(1)
    if (message) return { organizationId: message.organizationId, emailId: null }
  }
  return isMultiTenant(config) ? null : { organizationId: DEFAULT_ORGANIZATION_ID, emailId: null }
}

type SentStatus = 'delivered' | 'bounced' | 'complained'

async function setStatus(
  db: DB,
  sent: { organizationId: string; emailId: string | null },
  status: SentStatus,
  detail: Record<string, unknown>,
) {
  if (!sent.emailId) return
  await db
    .update(emails)
    .set({ status })
    .where(inOrganization(emails, sent.organizationId, eq(emails.id, sent.emailId)))
  await fireWebhooks(db, sent.organizationId, `email.${status}`, { email_id: sent.emailId, ...detail })
}

async function handleDelivery(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (sent) await setStatus(db, sent, 'delivered', { delivered_at: payload.delivery?.timestamp })
}

async function handleBounce(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (!sent) return
  const bounce = payload.bounce
  await setStatus(db, sent, 'bounced', { bounce_type: bounce?.bounceType, bounced_at: bounce?.timestamp })

  if (bounce?.bounceType !== 'Permanent') return
  for (const recipient of bounce.bouncedRecipients ?? []) {
    if (!recipient.emailAddress) continue
    await db
      .update(contacts)
      .set({ bounced: true, bouncedAt: new Date().toISOString() })
      .where(inOrganization(contacts, sent.organizationId, eq(contacts.email, recipient.emailAddress)))
  }
}

async function handleComplaint(db: DB, config: Config, payload: any) {
  const sent = await findSent(db, config, payload.mail?.messageId)
  if (!sent) return
  await setStatus(db, sent, 'complained', { complained_at: payload.complaint?.timestamp })

  for (const recipient of payload.complaint?.complainedRecipients ?? []) {
    if (!recipient.emailAddress) continue
    const now = new Date().toISOString()
    await db
      .update(contacts)
      .set({ unsubscribed: true, unsubscribedAt: now, complained: true, complainedAt: now })
      .where(inOrganization(contacts, sent.organizationId, eq(contacts.email, recipient.emailAddress)))
  }
}
