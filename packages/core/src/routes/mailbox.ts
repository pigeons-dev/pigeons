import { pageSize } from '../utils/cursor.js'
import { z } from 'zod'
import type { Request, Response, Router } from 'express'
import { eq } from 'drizzle-orm'
import { inboxes } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { actorOf, callingAgent, claimOf, organizationOf, requireAdmin, waitFor } from '../middleware/context.js'
import { deleteMessage, deleteThread } from '../services/retention.js'
import { dropMessage, releaseMessage } from '../services/screening.js'
import { MAX_WAIT_HOURS, holdMessage } from '../services/approvals.js'
import { ValidationError } from '../utils/errors.js'
import { addresses, attachmentInputs, oneOrMoreAddresses, subjectLine } from '../utils/validation.js'
import { downloadHeaders } from '../services/attachments.js'
import { messageFile } from '../services/message-files.js'
import { getMessage, getThread, listMessages, listThreads, presentMessage, takeMessage, updateThread } from '../services/inbox-service.js'
import { sendInboxMessage, type SendResult } from '../services/inbox-sender.js'
import { forwardMessage } from '../services/forwarding.js'
import { cancelScheduled, getScheduled, listScheduled, scheduleMessage } from '../services/scheduling.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const updateThreadSchema = z.object({
  status: z.enum(['open', 'closed', 'snoozed']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const TRUST = z.enum(['allowed', 'known', 'stranger', 'unverified'])
/** A day such as 2027-01-05, or a moment such as 2027-01-05T09:30:00Z */
const MOMENT = z.union([z.string().date(), z.string().datetime({ offset: true })]).transform((value) => new Date(value).toISOString())

const sendMessageSchema = z.object({
  to: oneOrMoreAddresses,
  cc: addresses.optional(),
  subject: subjectLine.optional(),
  html: z.string().optional(),
  text: z.string().optional(),
  inReplyTo: z.string().optional(),
  labels: z.array(z.string()).optional(),
  attachments: attachmentInputs.optional(),
  /** Send it at this time instead of now, up to 30 days ahead */
  scheduledAt: z.string().datetime({ offset: true }).optional(),
  /** Shown to the person who approves the message, if it has to be approved */
  reason: z.string().max(1000).optional(),
  /** Hours to wait for that approval */
  expiresInHours: z.number().positive().max(MAX_WAIT_HOURS).optional(),
})

const forwardSchema = z.object({
  to: oneOrMoreAddresses,
  cc: addresses.optional(),
  /** What to say about it, above the message that is passed on */
  text: z.string().max(100_000).optional(),
  includeAttachments: z.boolean().optional(),
  labels: z.array(z.string()).optional(),
  reason: z.string().max(1000).optional(),
  expiresInHours: z.number().positive().max(MAX_WAIT_HOURS).optional(),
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
  /** The agent a mailbox belongs to, if it has one: a message that is held when its time comes is held for that agent */
  const agentOf = async (organizationId: string, inboxId: string) =>
    (await db.select({ agentId: inboxes.agentId }).from(inboxes).where(inOrganization(inboxes, organizationId, eq(inboxes.id, inboxId))).limit(1))[0]?.agentId ?? null

  // Messages

  router.get(`${base}/messages`, async (req, res, next) => {
    try {
      const result = await listMessages(db, organizationOf(req), await mailbox(req), {
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
        direction: req.query.direction as string | undefined,
        threadId: (req.query.thread_id ?? req.query.threadId) as string | undefined,
        labels: labelFilter(req.query),
        // Blocked mail is for the operator. An agent is never shown it, even when it asks
        blocked: !callingAgent(req) && (req.query.blocked === 'true' || req.query.held === 'true'),
        // Of the blocked mail, only what screening holds and nobody has decided on yet
        held: !callingAgent(req) && req.query.held === 'true',
        // Search: words, who it is from, and when
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        from: typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.slice(0, 320) : undefined,
        after: req.query.after === undefined ? undefined : MOMENT.parse(req.query.after),
        before: req.query.before === undefined ? undefined : MOMENT.parse(req.query.before),
        // Received mail that nobody has taken yet, and waiting for it: how an agent hears of mail without a webhook
        fresh: req.query.new === 'true',
        trust: typeof req.query.trust === 'string' ? TRUST.array().parse(req.query.trust.split(',')) : undefined,
        automatic: req.query.automatic === 'true' ? true : req.query.automatic === 'false' ? false : undefined,
        // Waiting is for new mail. A search, or a list of everything, is asked once and answered once
        ...(req.query.new === 'true' && req.query.q === undefined ? waitFor(req, res) : {}),
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get(`${base}/messages/:messageId`, async (req, res, next) => {
    try {
      const result = await getMessage(db, organizationOf(req), await mailbox(req), req.params.messageId as string, {
        includeBlocked: !callingAgent(req),
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  // Of several copies of an agent that wait for mail, the one that takes a message deals with it
  router.post(`${base}/messages/:messageId/take`, async (req, res, next) => {
    try {
      res.json(await takeMessage(db, organizationOf(req), await mailbox(req), req.params.messageId as string, { includeBlocked: !callingAgent(req), claim: claimOf(req) }))
    } catch (err) {
      next(err)
    }
  })

  // A file of a message, always as a download. An agent gets the files of what it may read, and of nothing else
  router.get(`${base}/messages/:messageId/attachments/:attachmentId`, async (req, res, next) => {
    try {
      const file = await messageFile(db, config, organizationOf(req), await mailbox(req), req.params.messageId as string, req.params.attachmentId as string, {
        includeBlocked: !callingAgent(req),
      })
      res.set(downloadHeaders(file)).end(file.content)
    } catch (err) {
      next(err)
    }
  })

  // Mail that screening kept from the agent. Only an operator decides on it
  for (const [verb, decide] of [['release', releaseMessage], ['drop', dropMessage]] as const) {
    router.post(`${base}/messages/:messageId/${verb}`, async (req, res, next) => {
      try {
        requireAdmin(req)
        res.json(await decide(db, organizationOf(req), req.params.messageId as string, actorOf(req), await mailbox(req)))
      } catch (err) {
        next(err)
      }
    })
  }

  // Deleting is for an operator: an agent that was talked into it could remove what it was told
  router.delete(`${base}/messages/:messageId`, async (req, res, next) => {
    try {
      requireAdmin(req)
      res.json(await deleteMessage(db, organizationOf(req), await mailbox(req), req.params.messageId as string, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.delete(`${base}/threads/:threadId`, async (req, res, next) => {
    try {
      requireAdmin(req)
      res.json(await deleteThread(db, organizationOf(req), await mailbox(req), req.params.threadId as string, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  /** Answers a send: with the message, or with the approval it now waits for. */
  async function answer(req: Request, res: Response, result: SendResult, inboxId: string, held: { reason?: string; expiresInHours?: number }, more: Record<string, unknown> = {}) {
    if (!result.held) {
      res.status(201).json({ ...presentMessage(result.message!), ...more })
      return
    }
    const agentId = callingAgent(req)
    if (!agentId) throw new ValidationError('Only messages sent with an agent key can be held')
    const approval = await holdMessage(db, organizationOf(req), {
      agentId, inboxId, hold: result.hold, input: result.input, files: result.files, reason: held.reason, expiresInHours: held.expiresInHours, actor: actorOf(req),
    })
    res.status(202).json({
      status: 'held',
      approvalId: approval.id,
      message:
        approval.why === 'sender_check_failed'
          ? `Not sent yet: mail from ${approval.recipients.join(', ')} failed its sender check, so a person has to approve this reply.`
          : approval.why === 'secret_found'
          ? 'Not sent yet: the message seems to hold a password or a key, so a person has to approve it.'
          : approval.why === 'data_in_link'
          ? 'Not sent yet: a link or a picture in the message carries a long piece of data in its address, so a person has to approve it.'
          : approval.why === 'sender_not_confirmed'
          ? `Not sent yet: nobody could confirm that the mail from ${approval.recipients.join(', ')} really came from there, so a person has to approve this reply.`
          : `Not sent yet: this agent has not talked to ${approval.recipients.join(', ')} before, so a person has to approve this message.`,
      expiresAt: approval.expiresAt,
      ...more,
    })
  }

  router.post(`${base}/messages`, async (req, res, next) => {
    try {
      const { reason, expiresInHours, scheduledAt, ...message } = sendMessageSchema.parse(req.body)
      const organizationId = organizationOf(req)
      const inboxId = await mailbox(req)
      const sender = { actor: actorOf(req), asAgent: callingAgent(req) !== null }
      if (scheduledAt) {
        const scheduled = await scheduleMessage(db, config, organizationId, inboxId, await agentOf(organizationId, inboxId), message, scheduledAt, sender)
        res.status(202).json({ status: 'scheduled', scheduledId: scheduled.id, scheduledAt: scheduled.scheduledAt, message: `Not sent yet: it goes out at ${scheduled.scheduledAt}.` })
        return
      }
      await answer(req, res, await sendInboxMessage(db, config, organizationId, inboxId, message, sender), inboxId, { reason, expiresInHours })
    } catch (err) {
      next(err)
    }
  })

  // Passing a message on. The way out is that of any message: rules, checks and approval
  router.post(`${base}/messages/:messageId/forward`, async (req, res, next) => {
    try {
      const { reason, expiresInHours, ...input } = forwardSchema.parse(req.body)
      const inboxId = await mailbox(req)
      const { result, leftOut } = await forwardMessage(db, config, organizationOf(req), inboxId, req.params.messageId as string, input, { actor: actorOf(req), asAgent: callingAgent(req) !== null }, {
        includeBlocked: !callingAgent(req),
      })
      await answer(req, res, result, inboxId, { reason, expiresInHours }, leftOut.length > 0 ? { attachmentsLeftOut: leftOut } : {})
    } catch (err) {
      next(err)
    }
  })

  // Messages that wait for their time

  router.get(`${base}/scheduled`, async (req, res, next) => {
    try {
      res.json(await listScheduled(db, organizationOf(req), await mailbox(req), { limit: req.query.limit, cursor: req.query.cursor as string | undefined, status: req.query.status as string | undefined }))
    } catch (err) {
      next(err)
    }
  })

  router.get(`${base}/scheduled/:scheduledId`, async (req, res, next) => {
    try {
      res.json(await getScheduled(db, organizationOf(req), await mailbox(req), req.params.scheduledId as string))
    } catch (err) {
      next(err)
    }
  })

  router.delete(`${base}/scheduled/:scheduledId`, async (req, res, next) => {
    try {
      res.json(await cancelScheduled(db, organizationOf(req), await mailbox(req), req.params.scheduledId as string, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  // Threads

  router.get(`${base}/threads`, async (req, res, next) => {
    try {
      const result = await listThreads(db, organizationOf(req), await mailbox(req), {
        limit: pageSize(req.query.limit),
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
