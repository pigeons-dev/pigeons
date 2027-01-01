import { Router } from 'express'
import { handleMcpRequest } from '@pigeons/mcp'
import { createAuthMiddleware } from '../middleware/auth.js'
import { apiKeyOf, isPlatformRequest } from '../middleware/context.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { ForbiddenError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/**
 * `/mcp`: the Pigeons tools for an MCP client that connects over HTTP, with nothing to install. The caller sends an
 * API key with every request, and the tools are those of that key: an agent key gets its own agent's.
 *
 * Each tool call goes on to this server's own API with the caller's key. So there is one set of rules for who may
 * do what, the API's, and this door cannot open what the API keeps shut.
 */
export function createMcpRoutes(db: DB, config: Config): Router {
  const router = Router()
  const auth = createAuthMiddleware(db, config, { carriesOthers: true })

  router.post(
    '/',
    // MCP clients send a key as a bearer token. The API's own header works as well
    (req, _res, next) => {
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')
      if (bearer && !req.headers['x-api-key']) req.headers['x-api-key'] = bearer[1]
      next()
    },
    auth,
    rateLimit({ max: config.rateLimits?.agents ?? 100 }),
    async (req, res, next) => {
      try {
        if (isPlatformRequest(req)) throw new ForbiddenError("The platform key only manages organizations. Use one of the organization's keys", 'admin_key_required')
        await handleMcpRequest(
          // This very server, as it listens here
          { baseUrl: `http://127.0.0.1:${req.socket.localPort}`, apiKey: req.headers['x-api-key'] as string, readOnly: apiKeyOf(req).readOnly },
          req,
          res,
          req.body,
        )
      } catch (err) {
        if (res.headersSent) res.destroy()
        else next(err)
      }
    },
  )

  // Nothing is kept between requests, so there is no stream to open and no session to end
  router.all('/', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'This endpoint keeps no session. Send each request with POST' }, id: null })
  })

  return router
}
