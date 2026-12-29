import { z } from 'zod'
import type { Request, Router } from 'express'
import { actorOf, callingAgent, organizationOf } from '../middleware/context.js'
import { getAgent } from '../services/agent-service.js'
import { WORKER_STATES, addTaskMessage, cancelTask, createTask, getTask, listDirectory, listTasks } from '../services/tasks.js'
import { TASK_STATES } from '../db/schema.js'
import type { DB } from '../db/index.js'

const MAX_CHARACTERS = 256 * 1024
const content = {
  text: z.string().min(1).max(MAX_CHARACTERS).optional(),
  data: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= MAX_CHARACTERS, 'data is larger than 256 KB')
    .optional(),
  messageId: z.string().min(1).max(255).optional(),
}
const createSchema = z.object({ to: z.string().min(1), contextId: z.string().optional(), ...content })
const messageSchema = z.object({ state: z.enum(WORKER_STATES).optional(), ...content })
const listSchema = z.object({
  role: z.enum(['sent', 'received']).optional(),
  state: z.enum(TASK_STATES).optional(),
  context_id: z.string().optional(),
  trust: z.enum(['internal', 'external']).optional(),
  limit: z.coerce.number().int().positive().optional(),
  cursor: z.string().optional(),
})

/** Work that agents of one organization give each other: /v1/agents/:agent/tasks. */
export function addTaskRoutes(router: Router, db: DB, agentOf: (req: Request) => string): void {
  const agentId = async (req: Request) => (await getAgent(db, organizationOf(req), agentOf(req))).id
  const by = (req: Request) => ({ actor: actorOf(req), asAgent: callingAgent(req) !== null })

  router.get('/:agent/directory', async (req, res, next) => {
    try {
      res.json(await listDirectory(db, organizationOf(req), await agentId(req)))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:agent/tasks', async (req, res, next) => {
    try {
      const id = await agentId(req)
      res.status(201).json(await createTask(db, organizationOf(req), id, createSchema.parse(req.body), by(req)))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:agent/tasks', async (req, res, next) => {
    try {
      let closed = false
      res.on('close', () => (closed = true))
      const { context_id: contextId, ...query } = listSchema.parse(req.query)
      const wait = { waitSeconds: Number(req.query.wait) || 0, closed: () => closed }
      res.json(await listTasks(db, organizationOf(req), await agentId(req), { ...query, contextId, ...wait }))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:agent/tasks/:taskId', async (req, res, next) => {
    try {
      let closed = false
      res.on('close', () => (closed = true))
      const wait = { waitSeconds: Number(req.query.wait) || 0, closed: () => closed }
      res.json(await getTask(db, organizationOf(req), await agentId(req), req.params.taskId, wait))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:agent/tasks/:taskId/messages', async (req, res, next) => {
    try {
      const id = await agentId(req)
      res.status(201).json(await addTaskMessage(db, organizationOf(req), id, req.params.taskId, messageSchema.parse(req.body), by(req)))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:agent/tasks/:taskId/cancel', async (req, res, next) => {
    try {
      res.json(await cancelTask(db, organizationOf(req), await agentId(req), req.params.taskId, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })
}
