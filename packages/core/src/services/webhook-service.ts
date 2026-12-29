import { createHmac, randomBytes } from 'node:crypto'
import { eq, desc, lt } from 'drizzle-orm'
import { webhooks, webhookDeliveries, jobs } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { generateId } from '../utils/id.js'
import { NotFoundError } from '../utils/errors.js'
import { decryptSecret, encryptSecret } from '../utils/secret-box.js'
import { validateWebhookUrl, fetchWebhook } from '../utils/url-validation.js'
import type { DB } from '../db/index.js'

const VALID_EVENTS = [
  'email.sent',
  'email.delivered',
  'email.opened',
  'email.bounced',
  'email.complained',
  'email.failed',
  'inbox.message.received',
  'inbox.message.sent',
  'contact.created',
  'contact.updated',
  'contact.unsubscribed',
  'campaign.sent',
  'campaign.completed',
  'sequence.step.sent',
] as const

export interface CreateWebhookInput {
  url: string
  events: string[]
  secret?: string
}

export interface UpdateWebhookInput {
  url?: string
  events?: string[]
  status?: 'active' | 'disabled'
}

function secretContext(webhookId: string): string {
  return `webhook:${webhookId}`
}

/**
 * Stores every webhook secret under the current encryption key: secrets still in plain text, and secrets
 * encrypted with a previous key. Run at startup, so turning encryption on or replacing the key needs no
 * other step. Does nothing without a key.
 */
export async function encryptStoredWebhookSecrets(db: DB): Promise<{ updated: number; unreadable: number }> {
  const result = { updated: 0, unreadable: 0 }
  // cross-organization: the encryption key is the server's, so every stored secret is moved to it
  const rows = await db
    .select({ id: webhooks.id, organizationId: webhooks.organizationId, secret: webhooks.secret })
    .from(webhooks)
  for (const row of rows) {
    try {
      const { value, stale } = decryptSecret(row.secret, secretContext(row.id))
      if (!stale) continue
      await db
        .update(webhooks)
        .set({ secret: encryptSecret(value, secretContext(row.id)) })
        .where(inOrganization(webhooks, row.organizationId, eq(webhooks.id, row.id)))
      result.updated++
    } catch {
      result.unreadable++
    }
  }
  return result
}

export async function createWebhook(db: DB, organizationId: string, input: CreateWebhookInput) {
  const id = generateId('webhook')
  const secret = input.secret ?? `whsec_${randomBytes(32).toString('base64')}`

  await db.insert(webhooks).values({
    organizationId: organizationId,
    id,
    url: input.url,
    events: input.events,
    secret: encryptSecret(secret, secretContext(id)),
  })

  const [created] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  return { ...created!, secret }
}

export async function listWebhooks(
  db: DB,
  organizationId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  const limit = Math.min(opts.limit ?? 25, 100)
  const conditions = []
  if (opts.cursor) conditions.push(lt(webhooks.createdAt, opts.cursor))

  const data = await db
    .select()
    .from(webhooks)
    .where(inOrganization(webhooks, organizationId, ...conditions))
    .orderBy(desc(webhooks.createdAt))
    .limit(limit + 1)

  const hasMore = data.length > limit
  if (hasMore) data.pop()

  // Strip secrets from list response
  const sanitized = data.map(({ secret, ...rest }) => rest)

  return {
    data: sanitized,
    has_more: hasMore,
    next_cursor: hasMore ? data[data.length - 1].createdAt : null,
  }
}

export async function getWebhook(db: DB, organizationId: string, id: string) {
  const [webhook] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!webhook) throw new NotFoundError('Webhook', id)
  const { secret, ...rest } = webhook
  return rest
}

export async function updateWebhook(db: DB, organizationId: string, id: string, input: UpdateWebhookInput) {
  const [existing] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Webhook', id)

  const updates: Record<string, unknown> = {}
  if (input.url !== undefined) updates.url = input.url
  if (input.events !== undefined) updates.events = input.events
  if (input.status !== undefined) updates.status = input.status

  await db.update(webhooks).set(updates).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id)))

  const [updated] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  const { secret, ...rest } = updated!
  return rest
}

export async function deleteWebhook(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Webhook', id)

  await db.delete(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id)))
  return { id, deleted: true }
}

/** Legacy signature (X-Pigeons-Signature): hex HMAC-SHA256 of the body. It has no timestamp, so it can be replayed. */
export function signPayload(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

/** The HMAC key for a secret, as Standard Webhooks defines it: the base64 part after `whsec_`. */
function signingKey(secret: string): Buffer {
  const encoded = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret
  const isBase64 = encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  return isBase64 ? Buffer.from(encoded, 'base64') : Buffer.from(encoded, 'utf8')
}

/**
 * Standard Webhooks signature (webhook-signature header): base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`.
 * Covering the id and the timestamp lets a receiver reject old or repeated deliveries.
 */
export function signStandardWebhook(id: string, timestamp: number, payload: string, secret: string): string {
  const signature = createHmac('sha256', signingKey(secret)).update(`${id}.${timestamp}.${payload}`).digest('base64')
  return `v1,${signature}`
}

/** Tells the organization's webhooks that something happened. */
export async function fireWebhooks(
  db: DB,
  organizationId: string,
  eventType: string,
  payload: Record<string, unknown>,
) {
  const matchingWebhooks = await db
    .select()
    .from(webhooks)
    .where(inOrganization(webhooks, organizationId, eq(webhooks.status, 'active')))

  const matching = matchingWebhooks.filter((w) => w.events.includes(eventType))

  for (const webhook of matching) {
    const deliveryId = generateId('webhookDelivery')
    await db.insert(webhookDeliveries).values({
      organizationId: organizationId,
      id: deliveryId,
      webhookId: webhook.id,
      eventType,
      payload: { event: eventType, data: payload },
    })

    // Enqueue delivery job
    await db.insert(jobs).values({
      organizationId: organizationId,
      id: generateId('job'),
      type: 'webhook.deliver',
      payload: { deliveryId, webhookId: webhook.id },
      status: 'pending',
    })
  }
}

export async function deliverWebhook(db: DB, deliveryId: string) {
  const [delivery] = await db
    .select()
    .from(webhookDeliveries)
    // cross-organization: a job names the delivery, which says whose it is
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1)

  if (!delivery) return
  const { organizationId } = delivery

  const [webhook] = await db
    .select()
    .from(webhooks)
    .where(inOrganization(webhooks, organizationId, eq(webhooks.id, delivery.webhookId)))
    .limit(1)

  if (!webhook || webhook.status !== 'active') return

  // Check the URL before each delivery, so a blocked target is recorded with a clear reason
  try {
    await validateWebhookUrl(webhook.url)
  } catch {
    await db
      .update(webhookDeliveries)
      .set({
        responseBody: 'Webhook URL failed SSRF validation',
        attempts: delivery.attempts + 1,
      })
      .where(inOrganization(webhookDeliveries, organizationId, eq(webhookDeliveries.id, deliveryId)))
    await handleDeliveryFailure(db, organizationId, webhook.id, deliveryId, delivery.attempts + 1)
    return
  }

  let secret: string
  try {
    secret = decryptSecret(webhook.secret, secretContext(webhook.id)).value
  } catch (err) {
    await db
      .update(webhookDeliveries)
      .set({
        responseBody: err instanceof Error ? err.message : 'Webhook secret could not be decrypted',
        attempts: delivery.attempts + 1,
      })
      .where(inOrganization(webhookDeliveries, organizationId, eq(webhookDeliveries.id, deliveryId)))
    await handleDeliveryFailure(db, organizationId, webhook.id, deliveryId, delivery.attempts + 1)
    return
  }

  const body = JSON.stringify(delivery.payload)
  const timestamp = Math.floor(Date.now() / 1000)

  try {
    const response = await fetchWebhook(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': delivery.id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signStandardWebhook(delivery.id, timestamp, body, secret),
        'X-Pigeons-Signature': signPayload(body, secret),
        'X-Pigeons-Event': delivery.eventType,
        'X-Pigeons-Delivery': delivery.id,
      },
      body,
      signal: AbortSignal.timeout(10000),
    })

    await db
      .update(webhookDeliveries)
      .set({
        responseStatus: response.status,
        responseBody: (await response.text()).slice(0, 1000),
        attempts: delivery.attempts + 1,
      })
      .where(inOrganization(webhookDeliveries, organizationId, eq(webhookDeliveries.id, deliveryId)))

    if (response.ok) {
      await db
        .update(webhooks)
        .set({ lastTriggeredAt: new Date().toISOString(), failureCount: 0 })
        .where(inOrganization(webhooks, organizationId, eq(webhooks.id, webhook.id)))
    } else {
      await handleDeliveryFailure(db, organizationId, webhook.id, deliveryId, delivery.attempts + 1)
    }
  } catch (err) {
    await db
      .update(webhookDeliveries)
      .set({
        responseBody: err instanceof Error ? err.message : 'Unknown error',
        attempts: delivery.attempts + 1,
      })
      .where(inOrganization(webhookDeliveries, organizationId, eq(webhookDeliveries.id, deliveryId)))

    await handleDeliveryFailure(db, organizationId, webhook.id, deliveryId, delivery.attempts + 1)
  }
}

async function handleDeliveryFailure(
  db: DB,
  organizationId: string,
  webhookId: string,
  deliveryId: string,
  attempts: number,
) {
  const [webhook] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, webhookId))).limit(1)
  if (!webhook) return

  const newFailureCount = webhook.failureCount + 1
  await db
    .update(webhooks)
    .set({ failureCount: newFailureCount })
    .where(inOrganization(webhooks, organizationId, eq(webhooks.id, webhookId)))

  // Retry with exponential backoff: 1m, 5m, 15m (max 3 attempts)
  if (attempts < 3) {
    const delays = [60, 300, 900]
    const delay = delays[attempts - 1] ?? 900
    const nextRetryAt = new Date(Date.now() + delay * 1000).toISOString()

    await db
      .update(webhookDeliveries)
      .set({ nextRetryAt })
      .where(inOrganization(webhookDeliveries, organizationId, eq(webhookDeliveries.id, deliveryId)))

    await db.insert(jobs).values({
      organizationId: organizationId,
      id: generateId('job'),
      type: 'webhook.deliver',
      payload: { deliveryId, webhookId },
      status: 'pending',
      runAt: nextRetryAt,
    })
  }

  // Auto-disable after 10 consecutive failures
  if (newFailureCount >= 10) {
    await db
      .update(webhooks)
      .set({ status: 'disabled' as const })
      .where(inOrganization(webhooks, organizationId, eq(webhooks.id, webhookId)))
  }
}
