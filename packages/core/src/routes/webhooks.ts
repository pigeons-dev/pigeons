import { pageSize } from '../utils/cursor.js'
import { Router, type Request } from 'express'
import { z } from 'zod'
import {
  WEBHOOK_EVENTS,
  createWebhook,
  listDeliveries,
  replayDelivery,
  rotateWebhookSecret,
  listWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
} from '../services/webhook-service.js'
import { getAgent } from '../services/agent-service.js'
import { ValidationError } from '../utils/errors.js'
import { validateWebhookUrl } from '../utils/url-validation.js'
import { actorOf, organizationOf } from '../middleware/context.js'
import { audit } from '../services/audit.js'
import type { DB } from '../db/index.js'

const webhookEventSchema = z.string().refine(
  (e) => (WEBHOOK_EVENTS as readonly string[]).includes(e),
  { message: 'Invalid webhook event type' },
)

const createWebhookSchema = z.object({
  url: z.string().url(),
  events: z.array(webhookEventSchema).min(1),
  secret: z.string().min(16).optional(),
  /** Only hear about this agent, by handle or id */
  agent: z.string().min(1).optional(),
})

const updateWebhookSchema = z.object({
  url: z.string().url().optional(),
  events: z.array(webhookEventSchema).min(1).optional(),
  status: z.enum(['active', 'disabled']).optional(),
})

// Deliveries carry event data and signatures, so new webhook URLs must be encrypted in transit
export function requireHttps(url: string) {
  if (!url.toLowerCase().startsWith('https://')) throw new ValidationError('Webhook URL must use https')
}

export function createWebhookRoutes(db: DB): Router {
  const router = Router()
  // A webhook is a copy of everything that happens, sent somewhere else. Who set one up, and where to, is worth
  // knowing afterwards. Only the host is kept: an address can carry a password
  const noted = (req: Request, action: string, id: string, detail?: Record<string, unknown>) =>
    audit(db, organizationOf(req), { actor: actorOf(req), action, target: id, detail })
  const hostOf = (url: string) => new URL(url).host

  router.post('/', async (req, res, next) => {
    try {
      const { agent, ...body } = createWebhookSchema.parse(req.body)
      requireHttps(body.url)
      await validateWebhookUrl(body.url)
      const result = await createWebhook(db, organizationOf(req), {
        ...body,
        agentId: agent ? (await getAgent(db, organizationOf(req), agent)).id : null,
      })
      await noted(req, 'webhook.created', result.id, { host: hostOf(result.url), events: result.events })
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const result = await listWebhooks(db, organizationOf(req), {
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const result = await getWebhook(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', async (req, res, next) => {
    try {
      const body = updateWebhookSchema.parse(req.body)
      if (body.url) {
        requireHttps(body.url)
        await validateWebhookUrl(body.url)
      }
      const result = await updateWebhook(db, organizationOf(req), req.params.id, body)
      await noted(req, 'webhook.updated', result.id, { ...body, ...(body.url ? { url: undefined, host: hostOf(body.url) } : {}) })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await deleteWebhook(db, organizationOf(req), req.params.id)
      await noted(req, 'webhook.deleted', req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/rotate-secret', async (req, res, next) => {
    try {
      const result = await rotateWebhookSecret(db, organizationOf(req), req.params.id)
      await noted(req, 'webhook.secret_replaced', result.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id/deliveries', async (req, res, next) => {
    try {
      const result = await listDeliveries(db, organizationOf(req), req.params.id, {
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/deliveries/:deliveryId/replay', async (req, res, next) => {
    try {
      res.status(202).json(await replayDelivery(db, organizationOf(req), req.params.id, req.params.deliveryId))
    } catch (err) {
      next(err)
    }
  })

  return router
}
