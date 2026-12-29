import { pageSize } from '../utils/cursor.js'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { actorOf, callingAgent, organizationOf, requireAdmin, waitFor } from '../middleware/context.js'
import { approve, cancel, getApproval, listApprovals, reject } from '../services/approvals.js'
import { getAgent } from '../services/agent-service.js'
import { ValidationError } from '../utils/errors.js'
import { subjectLine } from '../utils/validation.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const STATUSES = ['pending', 'approved', 'rejected', 'expired', 'canceled']
const scope = z.enum(['address', 'domain'])

const approveSchema = z.object({
  allow: scope.optional(),
  subject: subjectLine.optional(),
  text: z.string().optional(),
  html: z.string().optional(),
})
const rejectSchema = z.object({ reason: z.string().max(1000).optional(), block: scope.optional() })

/**
 * An agent learns that a person or a key decided, and not which one: the address of the approver would give it, and
 * whoever steers it, someone to write to.
 */
function shownTo<T extends { decidedBy: string | null }>(req: Request, approval: T): T {
  return callingAgent(req) ? { ...approval, decidedBy: approval.decidedBy?.split(':')[0] ?? null } : approval
}

/** An agent sees and withdraws its own approvals. Deciding takes an admin key, or the link sent to the approver. */
export function createApprovalRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      const status = req.query.status as string | undefined
      if (status && !STATUSES.includes(status)) throw new ValidationError(`Invalid status: ${status}`)
      const named = req.query.agent as string | undefined
      const agentId = callingAgent(req) ?? (named ? (await getAgent(db, organizationOf(req), named)).id : undefined)
      const page = await listApprovals(db, organizationOf(req), {
        status,
        agentId,
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
      })
      res.json({ ...page, data: page.data.map((approval) => shownTo(req, approval)) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const approval = await getApproval(db, organizationOf(req), req.params.id, {
        agentId: callingAgent(req) ?? undefined, ...waitFor(req, res),
      })
      res.json(shownTo(req, approval))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/approve', async (req, res, next) => {
    try {
      requireAdmin(req)
      const body = approveSchema.parse(req.body ?? {})
      res.json(await approve(db, config, organizationOf(req), req.params.id, { by: actorOf(req), ...body }))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/reject', async (req, res, next) => {
    try {
      requireAdmin(req)
      const body = rejectSchema.parse(req.body ?? {})
      res.json(await reject(db, organizationOf(req), req.params.id, { by: actorOf(req), ...body }))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/cancel', async (req, res, next) => {
    try {
      res.json(shownTo(req, await cancel(db, organizationOf(req), req.params.id, actorOf(req), callingAgent(req) ?? undefined)))
    } catch (err) {
      next(err)
    }
  })

  return router
}
