import { z } from 'zod'
import type { Request, Router } from 'express'
import { organizationOf } from '../middleware/context.js'
import { getMessage, getThread, listMessages, listThreads, updateThread } from '../services/inbox-service.js'
import { sendInboxMessage } from '../services/inbox-sender.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const updateThreadSchema = z.object({
  status: z.enum(['open', 'closed', 'snoozed']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const sendMessageSchema = z.object({
  to: z.union([z.string().email(), z.array(z.string().email())]),
  cc: z.array(z.string().email()).optional(),
  subject: z.string().min(1).optional(),
  html: z.string().optional(),
  text: z.string().optional(),
  inReplyTo: z.string().optional(),
  labels: z.array(z.string()).optional(),
})

/** Labels to filter by: `label=a` for one, `labels=a,b` for items that carry every listed label. */
export function labelFilter(query: Record<string, unknown>): string[] {
  const values = [query.label, query.labels].filter((value): value is string => typeof value === 'string')
  return values.flatMap((value) => value.split(',')).map((label) => label.trim()).filter(Boolean)
}

/**
 * Messages and threads of a mailbox. The same endpoints serve an inbox (/v1/inboxes/:id/...) and an agent
 * (/v1/agents/:agent/...); `mailbox` says which inbox a request is about.
 */
export function addMailboxRoutes(
  router: Router,
  db: DB,
  config: Config,
  base: string,
  mailbox: (req: Request) => string | Promise<string>,
): void {
  // Messages

  router.get(`${base}/messages`, async (req, res, next) => {
    try {
      const result = await listMessages(db, organizationOf(req), await mailbox(req), {
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
        cursor: req.query.cursor as string | undefined,
        direction: req.query.direction as string | undefined,
        threadId: (req.query.thread_id ?? req.query.threadId) as string | undefined,
        labels: labelFilter(req.query),
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get(`${base}/messages/:messageId`, async (req, res, next) => {
    try {
      const result = await getMessage(db, organizationOf(req), await mailbox(req), req.params.messageId as string)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post(`${base}/messages`, async (req, res, next) => {
    try {
      const body = sendMessageSchema.parse(req.body)
      const result = await sendInboxMessage(db, config, organizationOf(req), await mailbox(req), body)
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  // Threads

  router.get(`${base}/threads`, async (req, res, next) => {
    try {
      const result = await listThreads(db, organizationOf(req), await mailbox(req), {
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
        cursor: req.query.cursor as string | undefined,
        status: req.query.status as string | undefined,
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get(`${base}/threads/:threadId`, async (req, res, next) => {
    try {
      const result = await getThread(db, organizationOf(req), await mailbox(req), req.params.threadId as string)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.patch(`${base}/threads/:threadId`, async (req, res, next) => {
    try {
      const body = updateThreadSchema.parse(req.body)
      const result = await updateThread(db, organizationOf(req), await mailbox(req), req.params.threadId as string, body)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })
}
