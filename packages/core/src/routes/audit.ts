import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { organizationOf } from '../middleware/context.js'
import { getAgent } from '../services/agent-service.js'
import { listAudit } from '../services/audit.js'
import type { DB } from '../db/index.js'

export function createAuditRoutes(db: DB): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      const agent = req.query.agent as string | undefined
      // The id of a deleted agent still finds what it did
      const agentId = agent && !agent.startsWith('agt_') ? (await getAgent(db, organizationOf(req), agent)).id : agent
      res.json(
        await listAudit(db, organizationOf(req), {
          agentId,
          action: req.query.action as string | undefined,
          limit: pageSize(req.query.limit),
          cursor: req.query.cursor as string | undefined,
        }),
      )
    } catch (err) {
      next(err)
    }
  })

  return router
}
