import { Router } from 'express'
import { z } from 'zod'
import { createApiKeyRecord, listApiKeys, revokeApiKey } from '../services/api-key-service.js'
import { ForbiddenError, ValidationError } from '../utils/errors.js'
import { SCOPE_RESOURCES, canGrant, normalizeScopes } from '../utils/scopes.js'
import type { DB } from '../db/index.js'

const createKeySchema = z.object({
  name: z.string().min(1),
  scopes: z.array(z.string()).min(1, 'List at least one scope, or leave scopes out for full access').optional(),
  expiresAt: z.string().datetime().optional(),
})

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
      const creator = ((req as any).apiKey.scopes as string[] | null) ?? null
      if (!canGrant(creator, scopes ?? null)) {
        throw new ForbiddenError('This API key cannot create a key with more access than it has')
      }

      const result = await createApiKeyRecord(db, { ...body, scopes })
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (_req, res, next) => {
    try {
      const data = await listApiKeys(db)
      res.json({ data })
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await revokeApiKey(db, req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  return router
}
