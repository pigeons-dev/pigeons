import { Router } from 'express'
import { z } from 'zod'
import { actorOf, callingAgent, organizationOf, requireAdmin } from '../middleware/context.js'
import { approve, cancel, getApproval, listApprovals, reject } from '../services/approvals.js'
import { getAgent } from '../services/agent-service.js'
import { ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const STATUSES = ['pending', 'approved', 'rejected', 'expired', 'canceled']
const scope = z.enum(['address', 'domain'])

const approveSchema = z.object({
  allow: scope.optional(),
  subject: z.string().min(1).optional(),
  text: z.string().optional(),
  html: z.string().optional(),
})
const rejectSchema = z.object({ reason: z.string().max(1000).optional(), block: scope.optional() })

/** An agent sees and withdraws its own approvals. Deciding takes an admin key, or the link sent to the approver. */
export function createApprovalRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      const status = req.query.status as string | undefined
      if (status && !STATUSES.includes(status)) throw new ValidationError(`Invalid status: ${status}`)
      const named = req.query.agent as string | undefined
      const agentId = callingAgent(req) ?? (named ? (await getAgent(db, organizationOf(req), named)).id : undefined)
      res.json(
        await listApprovals(db, organizationOf(req), {
          status,
          agentId,
          limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
          cursor: req.query.cursor as string | undefined,
        }),
      )
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      let closed = false
      res.on('close', () => (closed = true))
      const waitSeconds = Number(req.query.wait) || 0
      const approval = await getApproval(db, organizationOf(req), req.params.id, {
        agentId: callingAgent(req) ?? undefined, waitSeconds, closed: () => closed,
      })
      res.json(approval)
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
      res.json(await cancel(db, organizationOf(req), req.params.id, actorOf(req), callingAgent(req) ?? undefined))
    } catch (err) {
      next(err)
    }
  })

  return router
}
