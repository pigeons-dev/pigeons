import { Router } from 'express'
import { z } from 'zod'
import {
  createWebhook,
  listWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
} from '../services/webhook-service.js'
import { ValidationError } from '../utils/errors.js'
import { validateWebhookUrl } from '../utils/url-validation.js'
import { organizationOf } from '../middleware/context.js'
import type { DB } from '../db/index.js'

const VALID_WEBHOOK_EVENTS = [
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

const webhookEventSchema = z.string().refine(
  (e) => (VALID_WEBHOOK_EVENTS as readonly string[]).includes(e),
  { message: 'Invalid webhook event type' },
)

const createWebhookSchema = z.object({
  url: z.string().url(),
  events: z.array(webhookEventSchema).min(1),
  secret: z.string().min(16).optional(),
})

const updateWebhookSchema = z.object({
  url: z.string().url().optional(),
  events: z.array(webhookEventSchema).min(1).optional(),
  status: z.enum(['active', 'disabled']).optional(),
})

// Deliveries carry event data and signatures, so new webhook URLs must be encrypted in transit
function requireHttps(url: string) {
  if (!url.toLowerCase().startsWith('https://')) throw new ValidationError('Webhook URL must use https')
}

export function createWebhookRoutes(db: DB): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      const body = createWebhookSchema.parse(req.body)
      requireHttps(body.url)
      await validateWebhookUrl(body.url)
      const result = await createWebhook(db, organizationOf(req), body)
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const result = await listWebhooks(db, organizationOf(req), {
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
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
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await deleteWebhook(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  return router
}
