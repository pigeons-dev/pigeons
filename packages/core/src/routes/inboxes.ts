import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { z } from 'zod'
import {
  createInbox,
  getInbox,
  listInboxes,
  updateInbox,
  deleteInbox,
  pauseInbox,
  resumeInbox,
  setCatchAll,
} from '../services/inbox-service.js'
import { organizationOf } from '../middleware/context.js'
import { addMailboxRoutes, labelFilter } from './mailbox.js'
import { requireHttps } from './webhooks.js'
import { syncInboxWebhook } from '../services/webhook-service.js'
import { validateWebhookUrl } from '../utils/url-validation.js'
import { ForbiddenError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const createInboxSchema = z.object({
  name: z.string().min(1).max(255),
  emailAddress: z.string().email(),
  description: z.string().max(1000).optional(),
  webhookUrl: z.string().url().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  labels: z.array(z.string()).optional(),
})

const updateInboxSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(1000).optional(),
  webhookUrl: z.string().url().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  labels: z.array(z.string()).optional(),
  autoReplyEnabled: z.boolean().optional(),
})

async function checkWebhookUrl(url: string) {
  requireHttps(url)
  await validateWebhookUrl(url)
}

export function createInboxRoutes(db: DB, config: Config): Router {
  const router = Router()

  // A key limited to single inboxes (inbox:<id> scopes) may read those inboxes, and read and send their messages
  // and threads. It cannot create, change or delete inboxes, or reach any other inbox.
  router.use((req, _res, next) => {
    const allowed = (req as any).scopedInboxIds as Set<string> | undefined
    if (!allowed) return next()

    const [, inboxId, section] = req.path.split('/')
    if (!inboxId) {
      return req.method === 'GET' ? next() : next(new ForbiddenError())
    }
    if (!allowed.has(inboxId)) return next(new ForbiddenError('This API key cannot access that inbox'))
    if (section === 'messages' || section === 'threads') return next()
    if (!section && req.method === 'GET') return next()
    next(new ForbiddenError())
  })

  router.post('/', async (req, res, next) => {
    try {
      const body = createInboxSchema.parse(req.body)
      if (body.webhookUrl) await checkWebhookUrl(body.webhookUrl)
      const result = await createInbox(db, config, organizationOf(req), body)
      const webhookSecret = body.webhookUrl ? await syncInboxWebhook(db, organizationOf(req), result, body.webhookUrl) : null
      res.status(201).json({ ...result, ...(webhookSecret ? { webhookSecret } : {}) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const result = await listInboxes(db, organizationOf(req), {
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
        status: req.query.status as string | undefined,
        labels: labelFilter(req.query),
        ids: (req as any).scopedInboxIds ? [...((req as any).scopedInboxIds as Set<string>)] : undefined,
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const result = await getInbox(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', async (req, res, next) => {
    try {
      const body = updateInboxSchema.parse(req.body)
      if (body.webhookUrl) await checkWebhookUrl(body.webhookUrl)
      const result = await updateInbox(db, organizationOf(req), req.params.id, body)
      const webhookSecret =
        body.webhookUrl !== undefined ? await syncInboxWebhook(db, organizationOf(req), result, body.webhookUrl) : null
      res.json({ ...result, ...(webhookSecret ? { webhookSecret } : {}) })
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await deleteInbox(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/pause', async (req, res, next) => {
    try {
      const result = await pauseInbox(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/resume', async (req, res, next) => {
    try {
      const result = await resumeInbox(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/catch-all', async (req, res, next) => {
    try {
      const result = await setCatchAll(db, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  addMailboxRoutes(router, db, config, '/:id', (req) => req.params.id as string)

  return router
}
