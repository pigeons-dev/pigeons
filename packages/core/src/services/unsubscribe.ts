import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { contacts, subscriptionTopics } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { fireWebhooks } from './webhook-service.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

interface UnsubscribeTarget {
  id: string
  organizationId: string
  unsubscribeToken: string | null
}

/**
 * The contact's own unsubscribe link, or null when the server has no public https URL (PIGEONS_BASE_URL).
 * The link holds a random token instead of the contact's address, so it cannot be guessed or forged.
 */
export async function unsubscribeUrl(
  db: DB,
  config: Config,
  contact: UnsubscribeTarget,
  topicId?: string | null,
): Promise<string | null> {
  if (!config.baseUrl?.toLowerCase().startsWith('https://')) return null

  let token = contact.unsubscribeToken
  if (!token) {
    token = randomBytes(24).toString('base64url')
    await db.update(contacts).set({ unsubscribeToken: token }).where(inOrganization(contacts, contact.organizationId, eq(contacts.id, contact.id)))
    contact.unsubscribeToken = token
  }

  const base = config.baseUrl.replace(/\/+$/, '')
  return `${base}/v1/u/${token}${topicId ? `?topic=${encodeURIComponent(topicId)}` : ''}`
}

/**
 * List-Unsubscribe headers for a marketing email. With a link, mail clients can unsubscribe in one click
 * (RFC 8058), which Gmail and Yahoo require from bulk senders. Without one, only the mailto form is offered.
 */
export function unsubscribeHeaders(
  url: string | null,
  fromEmail: string,
  topicId?: string | null,
): Record<string, string> {
  if (url) {
    return { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
  }
  const mailbox = topicId ? `unsubscribe+${topicId}` : 'unsubscribe'
  return { 'List-Unsubscribe': `<mailto:${mailbox}@${fromEmail.split('@')[1]}?subject=unsubscribe>` }
}

/** Unsubscribes the contact behind a token: from one topic when it exists, otherwise from everything. */
export async function unsubscribeByToken(db: DB, token: string, topicId?: string): Promise<boolean> {
  // cross-organization: the link carries only the token, which belongs to one contact
  const [contact] = await db.select().from(contacts).where(eq(contacts.unsubscribeToken, token)).limit(1)
  if (!contact) return false

  let topic: { id: string } | undefined
  if (topicId) {
    ;[topic] = await db
      .select({ id: subscriptionTopics.id })
      .from(subscriptionTopics)
      .where(inOrganization(subscriptionTopics, contact.organizationId, eq(subscriptionTopics.id, topicId)))
      .limit(1)
  }

  let changed = false
  if (topic) {
    const current = (contact.unsubscribedTopics ?? []) as string[]
    if (!current.includes(topic.id)) {
      changed = true
      await db
        .update(contacts)
        .set({ unsubscribedTopics: [...current, topic.id] })
        .where(inOrganization(contacts, contact.organizationId, eq(contacts.id, contact.id)))
    }
  } else if (!contact.unsubscribed) {
    changed = true
    await db
      .update(contacts)
      .set({ unsubscribed: true, unsubscribedAt: new Date().toISOString() })
      .where(inOrganization(contacts, contact.organizationId, eq(contacts.id, contact.id)))
  }

  // The link can be opened any number of times, by anyone who has the email. Only the first time is news
  if (changed) {
    await fireWebhooks(db, contact.organizationId, 'contact.unsubscribed', {
      contact_id: contact.id,
      ...(topic ? { topic_id: topic.id } : {}),
    })
  }
  return true
}
