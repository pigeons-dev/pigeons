import type { Request, Response, NextFunction } from 'express'
import { eq } from 'drizzle-orm'
import { apiKeys } from '../db/schema.js'
import { hashApiKey } from '../utils/crypto.js'
import { AuthError, ForbiddenError } from '../utils/errors.js'
import { grants, scopedInboxIds, type ScopeResource } from '../utils/scopes.js'
import type { DB } from '../db/index.js'

export function createAuthMiddleware(db: DB) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const token = req.headers['x-api-key'] as string | undefined
    if (!token) {
      return next(new AuthError('Missing x-api-key header'))
    }

    if (!token.startsWith('pgn_')) {
      return next(new AuthError())
    }

    const hash = hashApiKey(token)
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.hash, hash)).limit(1)

    if (!key) {
      return next(new AuthError())
    }

    if (key.expiresAt && new Date(key.expiresAt) < new Date()) {
      return next(new AuthError('API key has expired'))
    }

    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(eq(apiKeys.id, key.id))

    ;(req as any).apiKey = key
    next()
  }
}

/**
 * Allows the request when the key's scopes cover the resource: reading for GET and HEAD, writing for anything
 * else. A key limited to single inboxes is let through to the inbox routes, which enforce the inbox ids.
 */
export function requireScopes(resource: ScopeResource) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = (req as any).apiKey
    if (!key) return next(new AuthError())

    const scopes = (key.scopes as string[] | null) ?? null
    const action = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
    if (grants(scopes, resource, action)) return next()

    if (resource === 'inboxes') {
      const inboxIds = scopedInboxIds(scopes)
      if (inboxIds.size > 0) {
        ;(req as any).scopedInboxIds = inboxIds
        return next()
      }
    }

    next(new ForbiddenError(`This API key needs the '${resource}:${action}' scope`))
  }
}
