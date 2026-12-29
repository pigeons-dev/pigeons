import { createHmac, randomBytes } from 'node:crypto'
import { eq, desc, lt } from 'drizzle-orm'
import { webhooks, webhookDeliveries, jobs } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { generateId } from '../utils/id.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { NotFoundError, ValidationError } from '../utils/errors.js'
import { decryptSecret, encryptSecret } from '../utils/secret-box.js'
import { readStart } from '../utils/read-limited.js'
import { validateWebhookUrl, fetchWebhook } from '../utils/url-validation.js'
import type { DB } from '../db/index.js'

export const WEBHOOK_EVENTS = [
  'email.sent',
  'email.delivered',
  'email.opened',
  'email.bounced',
  'email.complained',
  'email.failed',
  'inbox.message.received',
  'inbox.message.sent',
  'inbox.message.delivered',
  'inbox.message.bounced',
  'inbox.message.complained',
  'message.held',
  'message.approved',
  'message.rejected',
  'message.canceled',
  'message.expired',
  'message.blocked',
  'message.review',
  'message.released',
  'thread.limit_reached',
  'task.received',
  'task.updated',
  'task.canceled',
  'task.limit_reached',
  'slack.message.received',
  'slack.message.sent',
  'slack.disconnected',
  'suppression.created',
  'sending.warning',
  'sending.paused',
  'sending.resumed',
  'contact.created',
  'contact.updated',
  'contact.unsubscribed',
  'campaign.sent',
  'campaign.completed',
  'campaign.paused',
  'sequence.step.sent',
] as const

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** Blocked mail is for the operator, so a webhook that belongs to one agent does not hear about it. */
const OPERATOR_ONLY = new Set<string>(['message.blocked', 'message.review'])

export interface CreateWebhookInput {
  url: string
  events: string[]
  secret?: string
  /** Only hear about this agent */
  agentId?: string | null
  /** Set when this is the webhookUrl of an inbox */
  inboxId?: string
}

export interface UpdateWebhookInput {
  url?: string
  events?: string[]
  status?: 'active' | 'disabled'
}

function secretContext(webhookId: string): string {
  return `webhook:${webhookId}`
}
const previousContext = (webhookId: string) => `webhook:${webhookId}:previous`

/** How long the secret before a change still signs deliveries */
const OVERLAP_HOURS = 24

type Webhook = typeof webhooks.$inferSelect

/** A webhook as it is shown. Its secrets are only ever given once, when they are made. */
function present({ secret: _secret, previousSecret, previousSecretExpiresAt, ...rest }: Webhook) {
  const overlapping = previousSecret !== null && previousSecretExpiresAt !== null && previousSecretExpiresAt > new Date().toISOString()
  return { ...rest, previousSecretExpiresAt: overlapping ? previousSecretExpiresAt : null }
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
    .select({ id: webhooks.id, organizationId: webhooks.organizationId, secret: webhooks.secret, previousSecret: webhooks.previousSecret })
    .from(webhooks)
  for (const row of rows) {
    for (const [column, stored, context] of [
      ['secret', row.secret, secretContext(row.id)],
      ['previousSecret', row.previousSecret, previousContext(row.id)],
    ] as const) {
      if (stored === null) continue
      try {
        const { value, stale } = decryptSecret(stored, context)
        if (!stale) continue
        await db
          .update(webhooks)
          .set({ [column]: encryptSecret(value, context) })
          .where(inOrganization(webhooks, row.organizationId, eq(webhooks.id, row.id)))
        result.updated++
      } catch {
        result.unreadable++
      }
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
    agentId: input.agentId ?? null,
    inboxId: input.inboxId ?? null,
    url: input.url,
    events: input.events,
    secret: encryptSecret(secret, secretContext(id)),
  })

  const [created] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  return { ...present(created!), secret }
}

/**
 * Gives a webhook a new secret, which is returned here and nowhere else. Deliveries carry a signature of the old
 * one as well for a day, so the receiver can be changed without a moment in which it refuses them.
 */
export async function rotateWebhookSecret(db: DB, organizationId: string, id: string) {
  const [existing] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Webhook', id)
  const current = decryptSecret(existing.secret, secretContext(id)).value
  const secret = `whsec_${randomBytes(32).toString('base64')}`
  const [updated] = await db
    .update(webhooks)
    .set({
      secret: encryptSecret(secret, secretContext(id)),
      previousSecret: encryptSecret(current, previousContext(id)),
      previousSecretExpiresAt: new Date(Date.now() + OVERLAP_HOURS * 3_600_000).toISOString(),
    })
    .where(inOrganization(webhooks, organizationId, eq(webhooks.id, id)))
    .returning()
  return { ...present(updated), secret }
}

export async function listWebhooks(
  db: DB,
  organizationId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  const limit = pageSize(opts.limit)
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

  const sanitized = data.map(present)

  return {
    data: sanitized,
    has_more: hasMore,
    next_cursor: hasMore ? data[data.length - 1].createdAt : null,
  }
}

export async function getWebhook(db: DB, organizationId: string, id: string) {
  const [webhook] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!webhook) throw new NotFoundError('Webhook', id)
  return present(webhook)
}

export async function updateWebhook(db: DB, organizationId: string, id: string, input: UpdateWebhookInput) {
  const [existing] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  if (!existing) throw new NotFoundError('Webhook', id)

  const updates: Record<string, unknown> = {}
  if (input.url !== undefined) updates.url = input.url
  if (input.events !== undefined) updates.events = input.events
  if (input.status !== undefined) updates.status = input.status
  // Turning it back on gives it a fresh start, or the next failure would disable it again
  if (input.status === 'active') updates.failureCount = 0

  await db.update(webhooks).set(updates).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id)))

  const [updated] = await db.select().from(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.id, id))).limit(1)
  return present(updated!)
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
  eventType: WebhookEvent,
  payload: Record<string, unknown>,
) {
  const matchingWebhooks = await db
    .select()
    .from(webhooks)
    .where(inOrganization(webhooks, organizationId, eq(webhooks.status, 'active')))

  const matching = matchingWebhooks.filter(
    (webhook) =>
      webhook.events.includes(eventType) &&
      (!webhook.agentId || (webhook.agentId === payload.agent_id && !OPERATOR_ONLY.has(eventType))),
  )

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
  let previous: string[] = []
  try {
    secret = decryptSecret(webhook.secret, secretContext(webhook.id)).value
    if (webhook.previousSecret && webhook.previousSecretExpiresAt && webhook.previousSecretExpiresAt > new Date().toISOString()) {
      previous = [decryptSecret(webhook.previousSecret, previousContext(webhook.id)).value]
    }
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
        // Several signatures are separated by a space. A receiver accepts a delivery when one of them is right
        'webhook-signature': [secret, ...previous].map((key) => signStandardWebhook(delivery.id, timestamp, body, key)).join(' '),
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
        responseBody: (await readStart(response as never, 4000)).slice(0, 1000),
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

export async function listDeliveries(
  db: DB,
  organizationId: string,
  webhookId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  await getWebhook(db, organizationId, webhookId)
  const limit = pageSize(opts.limit)
  const rows = await db
    .select()
    .from(webhookDeliveries)
    .where(
      inOrganization(
        webhookDeliveries,
        organizationId,
        eq(webhookDeliveries.webhookId, webhookId),
        afterCursor(webhookDeliveries, opts.cursor),
      ),
    )
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
    .limit(limit + 1)
  const data = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data, has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

/**
 * Sends a delivery again. It keeps its id, which is also the webhook-id header, so a receiver that already
 * handled it can tell.
 */
export async function replayDelivery(db: DB, organizationId: string, webhookId: string, deliveryId: string) {
  const webhook = await getWebhook(db, organizationId, webhookId)
  if (webhook.status !== 'active') throw new ValidationError('This webhook is disabled. Set its status to active first')
  const [delivery] = await db
    .select()
    .from(webhookDeliveries)
    .where(
      inOrganization(
        webhookDeliveries,
        organizationId,
        eq(webhookDeliveries.webhookId, webhookId),
        eq(webhookDeliveries.id, deliveryId),
      ),
    )
    .limit(1)
  if (!delivery) throw new NotFoundError('Delivery', deliveryId)
  await db.insert(jobs).values({
    id: generateId('job'), organizationId, type: 'webhook.deliver', payload: { deliveryId, webhookId }, status: 'pending',
  })
  return { id: deliveryId, status: 'queued' }
}

/** Keeps an inbox's webhookUrl working: it is a webhook of its agent for new mail. Returns a new signing secret. */
export async function syncInboxWebhook(
  db: DB,
  organizationId: string,
  inbox: { id: string; agentId: string | null },
  url: string | null,
): Promise<string | null> {
  const [existing] = await db
    .select()
    .from(webhooks)
    .where(inOrganization(webhooks, organizationId, eq(webhooks.inboxId, inbox.id)))
    .limit(1)
  if (existing && url) {
    await updateWebhook(db, organizationId, existing.id, { url, status: 'active' })
    return null
  }
  if (existing) await deleteWebhook(db, organizationId, existing.id)
  if (!url) return null
  const created = await createWebhook(db, organizationId, {
    url, events: ['inbox.message.received'], agentId: inbox.agentId, inboxId: inbox.id,
  })
  return created.secret
}
