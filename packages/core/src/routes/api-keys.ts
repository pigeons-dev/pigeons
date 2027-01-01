import { Router } from 'express'
import { z } from 'zod'
import { actorOf, apiKeyOf, isPlatformRequest, organizationOf } from '../middleware/context.js'
import { ENVIRONMENT_KEY, createApiKeyRecord, listApiKeys, revokeApiKey } from '../services/api-key-service.js'
import { audit } from '../services/audit.js'
import { ForbiddenError, ValidationError } from '../utils/errors.js'
import { SCOPE_RESOURCES, canGrant, normalizeScopes } from '../utils/scopes.js'
import type { DB } from '../db/index.js'

const createKeySchema = z.object({
  name: z.string().min(1),
  scopes: z.array(z.string()).min(1, 'List at least one scope, or leave scopes out for full access').optional(),
  expiresAt: z.string().datetime().optional(),
  /** Makes an agent key: the handle or id of the agent it acts as */
  agent: z.string().min(1).optional(),
  /** The key reads, and changes nothing */
  readOnly: z.boolean().optional(),
})

/** `GET /v1/api-keys/self`: what the calling key is. Open to every key, so a program can check its own. */
export function createOwnApiKeyRoute(): Router {
  const router = Router()
  router.get('/', (req, res, next) => {
    try {
      if (isPlatformRequest(req)) {
        res.json({ kind: 'platform' })
        return
      }
      const { id, name, prefix, kind, organizationId, agentId, scopes, readOnly, expiresAt } = apiKeyOf(req)
      res.json({ id, name, prefix, kind, organizationId, agentId, scopes, readOnly, expiresAt })
    } catch (err) {
      next(err)
    }
  })
  return router
}

export function createApiKeyRoutes(db: DB): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      const body = createKeySchema.parse(req.body)

      let scopes: string[] | undefined
      if (body.scopes) {
        const normalized = normalizeScopes(body.scopes)
        if ('invalid' in normalized) {
          throw new ValidationError(
            `Unknown scope '${normalized.invalid}'. Use a resource (${SCOPE_RESOURCES.join(', ')}), optionally with :read or :write, inbox:<inbox id>, or *. Leave scopes out for full access.`,
          )
        }
        scopes = normalized.scopes
      }

      // A key can never create a key with more access than it has itself
      const creator = apiKeyOf(req).scopes ?? null
      if (body.agent && scopes) throw new ValidationError('An agent key acts as its agent and takes no scopes')
      const allowed = body.agent ? canGrant(creator, ['agents', 'inboxes']) : canGrant(creator, scopes ?? null)
      if (!allowed) {
        throw new ForbiddenError('This API key cannot create a key with more access than it has')
      }

      if (body.name === ENVIRONMENT_KEY) throw new ValidationError(`'${ENVIRONMENT_KEY}' is the name of the key from PIGEONS_API_KEY. Choose another name`)
      // Nor one that lasts longer
      const ends = apiKeyOf(req).expiresAt
      const expiresAt = ends && (!body.expiresAt || new Date(body.expiresAt) > new Date(ends)) ? ends : body.expiresAt
      const result = await createApiKeyRecord(db, organizationOf(req), { ...body, scopes, expiresAt })
      await audit(db, organizationOf(req), {
        actor: actorOf(req), action: 'key.created', agentId: result.agentId, target: result.id, detail: { name: result.name, scopes },
      })
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const data = await listApiKeys(db, organizationOf(req))
      res.json({ data })
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await revokeApiKey(db, organizationOf(req), req.params.id)
      await audit(db, organizationOf(req), { actor: actorOf(req), action: 'key.revoked', target: result.id })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  return router
}
