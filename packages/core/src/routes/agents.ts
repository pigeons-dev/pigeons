import { pageSize } from '../utils/cursor.js'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { actorOf, apiKeyOf, organizationOf } from '../middleware/context.js'
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  requireMailbox,
  updateAgent,
} from '../services/agent-service.js'
import { audit } from '../services/audit.js'
import { createContactRule, deleteContactRule, listContactRules } from '../services/contact-rules.js'
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js'
import { addA2aSettingsRoutes } from './a2a-settings.js'
import { addSlackRoutes } from './slack.js'
import { addTaskRoutes } from './tasks.js'
import { addMailboxRoutes, labelFilter } from './mailbox.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const fields = {
  description: z.string().max(1000),
  labels: z.array(z.string().min(1).max(100)).max(50),
  metadata: z.record(z.string(), z.unknown()),
}

const policy = z.object({
  inbound: z.enum(['allow', 'verified_only', 'rules_only']).optional(),
  outbound: z.enum(['allow', 'approve_new', 'rules_only']).optional(),
  screening: z.enum(['label', 'hold']).optional(),
})
const limit = z.number().int().min(0).max(100_000).optional()
const limits = z.object({ perRecipientPerHour: limit, newRecipientsPerDay: limit, turnsPerThreadPerHour: limit,
  messagesPerTask: limit, tasksPerAgentPerHour: limit, tasksPerHour: limit, messagesPerHour: limit, messagesPerDay: limit,
})

export const ruleSchema = z.object({
  action: z.enum(['allow', 'block']),
  match: z.string().min(1).max(320),
  direction: z.enum(['inbound', 'outbound', 'both']).optional(),
})

const createAgentSchema = z.object({
  handle: z.string(),
  name: z.string().min(1).max(255).optional(),
  description: fields.description.optional(),
  labels: fields.labels.optional(),
  metadata: fields.metadata.optional(),
  policy: policy.optional(),
  limits: limits.optional(),
  email: z.string().email().nullable().optional(),
})

const updateAgentSchema = z.object({
  handle: z.string().optional(),
  name: z.string().min(1).max(255).optional(),
  description: fields.description.nullable().optional(),
  labels: fields.labels.optional(),
  metadata: fields.metadata.optional(),
  status: z.enum(['active', 'paused']).optional(),
  policy: policy.optional(),
  limits: limits.nullable().optional(),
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
      const [, param, section, part] = req.path.split('/')
      if (!param) throw adminOnly()
      let requested = param
      try {
        requested = decodeURIComponent(param)
      } catch {
        throw new NotFoundError('Agent', param)
      }
      const agent = await getAgent(db, organizationOf(req), own)
      if (requested !== 'me' && requested !== agent.id && requested !== agent.handle) throw new NotFoundError('Agent', requested)
      const itsOwn = ['messages', 'threads', 'tasks', 'scheduled'].includes(section) || (section === 'slack' && part === 'messages')
      if (!itsOwn && req.method !== 'GET') throw adminOnly()
      next()
    } catch (err) {
      next(err)
    }
  })

  router.post('/', async (req, res, next) => {
    try {
      const body = createAgentSchema.parse(req.body)
      const agent = await createAgent(db, config, organizationOf(req), body)
      await audit(db, organizationOf(req), { actor: actorOf(req), action: 'agent.created', agentId: agent.id, target: agent.handle })
      res.status(201).json(agent)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const status = req.query.status as string | undefined
      if (status && status !== 'active' && status !== 'paused') throw new ValidationError(`Invalid status: ${status}`)
      const result = await listAgents(db, organizationOf(req), {
        limit: pageSize(req.query.limit),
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
      const agent = await updateAgent(db, config, organizationOf(req), agentOf(req), body)
      const { status, policy, limits } = body
      await audit(db, organizationOf(req), {
        actor: actorOf(req), action: 'agent.updated', agentId: agent.id, target: agent.handle,
        detail: { changed: Object.keys(body), status, policy, limits },
      })
      res.json(agent)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:agent', async (req, res, next) => {
    try {
      const deleted = await deleteAgent(db, organizationOf(req), agentOf(req))
      await audit(db, organizationOf(req), { actor: actorOf(req), action: 'agent.deleted', agentId: deleted.id })
      res.json(deleted)
    } catch (err) {
      next(err)
    }
  })

  // Contact rules. An agent can read the ones that apply to it, and only an admin key can change them.
  router.get('/:agent/rules', async (req, res, next) => {
    try {
      const agent = await getAgent(db, organizationOf(req), agentOf(req))
      res.json(await listContactRules(db, organizationOf(req), agent.id))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:agent/rules', async (req, res, next) => {
    try {
      const agent = await getAgent(db, organizationOf(req), agentOf(req))
      const rule = await createContactRule(db, organizationOf(req), agent.id, ruleSchema.parse(req.body), actorOf(req))
      res.status(201).json(rule)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:agent/rules/:ruleId', async (req, res, next) => {
    try {
      const agent = await getAgent(db, organizationOf(req), agentOf(req))
      res.json(await deleteContactRule(db, organizationOf(req), agent.id, req.params.ruleId, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  addTaskRoutes(router, db, agentOf)
  addA2aSettingsRoutes(router, db, config, agentOf)
  addSlackRoutes(router, db, config, agentOf)
  addMailboxRoutes(router, db, config, '/:agent', async (req) => requireMailbox(db, organizationOf(req), agentOf(req)))

  return router
}
