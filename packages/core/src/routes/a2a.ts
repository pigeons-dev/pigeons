import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import express, { Router, type Request, type Response } from 'express'
import { isStopping } from '../middleware/context.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { authenticate, publicAgent, publicBase } from '../services/a2a/contacts.js'
import { A2A_VERSION, A2aError, cardFor, errors } from '../services/a2a/protocol.js'
import { logError } from '../utils/log.js'
import { OPERATIONS } from '../services/a2a/server.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }

/** The operation behind an address of the HTTP binding, with what the address itself says. */
function restOperation(method: string, path: string): { name: string; params: Record<string, string> } | null {
  if (method === 'POST' && path === '/message:send') return { name: 'SendMessage', params: {} }
  if (method === 'POST' && path === '/message:stream') return { name: 'SendStreamingMessage', params: {} }
  if (method === 'GET' && path === '/tasks') return { name: 'ListTasks', params: {} }
  if (method === 'GET' && path === '/extendedAgentCard') return { name: 'GetExtendedAgentCard', params: {} }
  if (/^\/tasks\/[^/]+\/pushNotificationConfigs(\/[^/]+)?$/.test(path)) return { name: 'CreateTaskPushNotificationConfig', params: {} }
  const task = /^\/tasks\/([^/:]+)(?::(cancel|subscribe))?$/.exec(path)
  if (!task) return null
  let id: string
  try {
    id = decodeURIComponent(task[1])
  } catch {
    return null
  }
  const params = { id }
  if (!task[2]) return method === 'GET' ? { name: 'GetTask', params } : null
  if (task[2] === 'cancel') return method === 'POST' ? { name: 'CancelTask', params } : null
  return { name: 'SubscribeToTask', params }
}

const MINUTE = 60_000
const MAX_CALLS = 300

/** Limits each caller by itself. Behind a proxy all of them come from one address. */
function callLimit(max: number) {
  const calls = new Map<string, { count: number; resetAt: number }>()
  return (id: string) => {
    const now = Date.now()
    const current = calls.get(id)
    if (current && current.resetAt > now) {
      if (++current.count > max) throw errors.limited(`At most ${max} calls a minute`)
      return
    }
    calls.set(id, { count: 1, resetAt: now + MINUTE })
  }
}

const asA2a = (err: unknown): A2aError => {
  if (err instanceof A2aError) return err
  logError('An A2A call failed', err)
  return new A2aError('INTERNAL', -32603, 500, 'Internal error')
}

/** Agents on other servers call here, over JSON-RPC or HTTP. Each needs the key from its invitation. */
export function createA2aRoutes(db: DB, config: Config): Router {
  const router = Router()
  // Against floods of calls without a key. Callers with one are counted by themselves
  router.use(rateLimit({ windowMs: MINUTE, max: config.rateLimits?.agents ?? 6000 }))
  const countCall = callLimit(config.rateLimits?.agents ?? MAX_CALLS)

  router.get('/:agentId/.well-known/agent-card.json', async (req, res, next) => {
    try {
      const base = publicBase(config)
      const agent = base ? await publicAgent(db, req.params.agentId) : undefined
      if (!agent || !base) {
        res.status(404).json({ error: { code: 404, status: 'NOT_FOUND', message: 'There is no such card' } })
        return
      }
      const card = JSON.stringify(cardFor(agent, base, version))
      const etag = `"${createHash('sha256').update(card).digest('hex').slice(0, 32)}"`
      res.set({ 'Cache-Control': 'public, max-age=300', ETag: etag })
      if (req.get('if-none-match') === etag) res.status(304).end()
      else res.type('application/json').send(card)
    } catch (err) {
      next(err)
    }
  })

  const sendHttpError = (res: Response, error: A2aError) => {
    if (error.httpStatus === 401) res.set('WWW-Authenticate', 'Bearer')
    res.status(error.httpStatus).type('application/a2a+json').send(
      JSON.stringify({ error: { code: error.httpStatus, status: error.status, message: error.message, details: error.details } }),
    )
  }

  /** Checks the key before anything else, so a caller without one learns nothing, not even whether the agent exists. */
  async function enter(req: Request, res: Response) {
    let closed = false
    res.on('close', () => (closed = true))
    const contact = await authenticate(db, req.params.agentId as string, /^Bearer (\S+)$/i.exec(req.get('authorization') ?? '')?.[1])
    if (!contact) throw errors.unauthorized()
    countCall(contact.id)
    const asked = String(req.get('a2a-version') ?? req.query['A2A-Version'] ?? '').trim()
    if (asked !== A2A_VERSION) throw errors.version(asked)
    return { contact, closed: () => closed || isStopping() }
  }

  // The body is read as text, so that one that is not JSON gets the answer the protocol asks for
  const body = express.text({ type: () => true, limit: '1mb' })

  router.post('/:agentId', body, async (req, res) => {
    let id: string | number | null = null
    try {
      let request: any
      const caller = await enter(req, res).catch((err) => {
        const error = asA2a(err)
        if (error.httpStatus !== 401) throw error
        sendHttpError(res, error)
      })
      if (!caller) return
      try {
        request = JSON.parse(req.body)
      } catch {
        throw new A2aError('PARSE_ERROR', -32700, 400, 'Invalid JSON payload')
      }
      if (typeof request?.id === 'string' || typeof request?.id === 'number') id = request.id
      if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') throw new A2aError('INVALID_REQUEST', -32600, 400, 'Request payload validation error')
      const operation = Object.hasOwn(OPERATIONS, request.method) ? OPERATIONS[request.method] : undefined
      if (!operation) throw errors.method(request.method.slice(0, 100))
      const result = await operation(db, caller, request.params)
      res.json({ jsonrpc: '2.0', id, result })
    } catch (err) {
      const error = asA2a(err)
      // JSON-RPC says what went wrong in the body
      res.status(error.httpStatus === 500 ? 500 : 200).json({ jsonrpc: '2.0', id, error: { code: error.rpcCode, message: error.message, data: error.details } })
    }
  })

  router.use('/:agentId', body, async (req, res) => {
    try {
      const caller = await enter(req, res)
      const found = restOperation(req.method, req.path)
      if (!found) throw errors.method(`${req.method} ${req.path.slice(0, 100)}`)
      let params: unknown = req.query
      if (req.method !== 'GET') {
        try {
          params = req.body && typeof req.body === 'string' ? JSON.parse(req.body) : {}
        } catch {
          throw errors.invalid('body', 'Invalid JSON payload')
        }
      }
      // What the address says wins over the body
      const result = await OPERATIONS[found.name](db, caller, { ...(params as object), ...found.params })
      res.type('application/a2a+json').send(JSON.stringify(result))
    } catch (err) {
      sendHttpError(res, asA2a(err))
    }
  })

  return router
}
