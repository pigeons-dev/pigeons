import { Router, type Request } from 'express'
import { z } from 'zod'
import { apiKeyOf, organizationOf } from '../middleware/context.js'
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  requireMailbox,
  updateAgent,
} from '../services/agent-service.js'
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js'
import { addMailboxRoutes, labelFilter } from './mailbox.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const fields = {
  description: z.string().max(1000),
  labels: z.array(z.string().min(1).max(100)).max(50),
  metadata: z.record(z.string(), z.unknown()),
}

const createAgentSchema = z.object({
  handle: z.string(),
  name: z.string().min(1).max(255).optional(),
  description: fields.description.optional(),
  labels: fields.labels.optional(),
  metadata: fields.metadata.optional(),
  email: z.string().email().nullable().optional(),
})

const updateAgentSchema = z.object({
  handle: z.string().optional(),
  name: z.string().min(1).max(255).optional(),
  description: fields.description.nullable().optional(),
  labels: fields.labels.optional(),
  metadata: fields.metadata.optional(),
  status: z.enum(['active', 'paused']).optional(),
  email: z.string().email().optional(),
})

/** The agent a request names: a handle, an id, or `me` for the calling key's own agent. */
function agentOf(req: Request): string {
  const named = req.params.agent as string
  if (named !== 'me') return named
  const { agentId } = apiKeyOf(req)
  if (!agentId) throw new ForbiddenError('Only an agent key has an agent of its own', 'agent_key_required')
  return agentId
}

export function createAgentRoutes(db: DB, config: Config): Router {
  const router = Router()

  // An agent key reads its own agent and uses its mailbox. Any other agent looks as if it did not exist.
  router.use(async (req, _res, next) => {
    try {
      const own = (req as any).scopedAgentId as string | undefined
      if (!own) return next()

      const adminOnly = () => new ForbiddenError('An agent key cannot do that. Use an admin key', 'admin_key_required')
      const [, param, section] = req.path.split('/')
      if (!param) throw adminOnly()
      let requested = param
      try {
        requested = decodeURIComponent(param)
      } catch {
        throw new NotFoundError('Agent', param)
      }
      const agent = await getAgent(db, organizationOf(req), own)
      if (requested !== 'me' && requested !== agent.id && requested !== agent.handle) throw new NotFoundError('Agent', requested)
      if (section !== 'messages' && section !== 'threads' && req.method !== 'GET') throw adminOnly()
      next()
    } catch (err) {
      next(err)
    }
  })

  router.post('/', async (req, res, next) => {
    try {
      const body = createAgentSchema.parse(req.body)
      res.status(201).json(await createAgent(db, config, organizationOf(req), body))
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const status = req.query.status as string | undefined
      if (status && status !== 'active' && status !== 'paused') throw new ValidationError(`Invalid status: ${status}`)
      const result = await listAgents(db, organizationOf(req), {
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
        cursor: req.query.cursor as string | undefined,
        status,
        labels: labelFilter(req.query),
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:agent', async (req, res, next) => {
    try {
      res.json(await getAgent(db, organizationOf(req), agentOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:agent', async (req, res, next) => {
    try {
      const body = updateAgentSchema.parse(req.body)
      res.json(await updateAgent(db, config, organizationOf(req), agentOf(req), body))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:agent', async (req, res, next) => {
    try {
      res.json(await deleteAgent(db, organizationOf(req), agentOf(req)))
    } catch (err) {
      next(err)
    }
  })

  addMailboxRoutes(router, db, config, '/:agent', async (req) => requireMailbox(db, organizationOf(req), agentOf(req)))

  return router
}
