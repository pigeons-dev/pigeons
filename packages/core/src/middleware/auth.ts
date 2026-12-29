import type { Request, Response, NextFunction } from 'express'
import { eq } from 'drizzle-orm'
import { agents, apiKeys, inboxes, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { hashApiKey, sameSecret } from '../utils/crypto.js'
import { AuthError, ForbiddenError } from '../utils/errors.js'
import { grants, scopedInboxIds, type ScopeResource } from '../utils/scopes.js'
import { isPlatformRequest, requireAdmin, type ApiKeyRow } from './context.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

export function createAuthMiddleware(db: DB, config: Pick<Config, 'platformKey'> = {}) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = req.headers['x-api-key'] as string | undefined
      if (!token) throw new AuthError('Missing x-api-key header')
      if (!token.startsWith('pgn_')) throw new AuthError()

      if (config.platformKey && sameSecret(token, config.platformKey)) {
        ;(req as any).platform = true
        return next()
      }

      const hash = hashApiKey(token)
      // cross-organization: the key itself says which organization the request belongs to
      const [key] = await db.select().from(apiKeys).where(eq(apiKeys.hash, hash)).limit(1)
      if (!key) throw new AuthError()
      if (key.expiresAt && new Date(key.expiresAt) < new Date()) throw new AuthError('API key has expired')

      const [organization] = await db
        .select({ status: organizations.status })
        .from(organizations)
        .where(eq(organizations.id, key.organizationId))
        .limit(1)
      if (!organization) throw new AuthError()
      if (organization.status === 'suspended') {
        throw new ForbiddenError('This organization is suspended', 'organization_suspended')
      }

      if (key.kind === 'agent') {
        const [agent] = await db
          .select({ id: agents.id, status: agents.status })
          .from(agents)
          .where(inOrganization(agents, key.organizationId, eq(agents.id, key.agentId ?? '')))
          .limit(1)
        if (!agent) throw new AuthError()
        if (agent.status === 'paused') throw new ForbiddenError('This agent is paused', 'agent_paused')
      }

      await db
        .update(apiKeys)
        .set({ lastUsedAt: new Date().toISOString() })
        .where(inOrganization(apiKeys, key.organizationId, eq(apiKeys.id, key.id)))

      ;(req as any).apiKey = key
      next()
    } catch (err) {
      next(err)
    }
  }
}

/**
 * Allows the request when the key's scopes cover the resource: reading for GET and HEAD, writing for anything
 * else. A key limited to single inboxes is let through to the inbox routes, which enforce the inbox ids. An agent
 * key reaches its own agent and its own mailbox, and nothing else.
 */
export function requireScopes(db: DB, resource: ScopeResource) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (isPlatformRequest(req)) {
        throw new ForbiddenError('The platform key only manages organizations. Use one of the organization\'s keys', 'admin_key_required')
      }
      const key = (req as any).apiKey as ApiKeyRow | undefined
      if (!key) throw new AuthError()

      if (key.kind === 'agent') {
        if (resource === 'agents') {
          ;(req as any).scopedAgentId = key.agentId
          return next()
        }
        // The approval routes show an agent only its own approvals and never let it decide one
        if (resource === 'approvals') return next()
        if (resource === 'inboxes') {
          const mailboxes = await db
            .select({ id: inboxes.id })
            .from(inboxes)
            .where(inOrganization(inboxes, key.organizationId, eq(inboxes.agentId, key.agentId!)))
          ;(req as any).scopedInboxIds = new Set(mailboxes.map((mailbox) => mailbox.id))
          return next()
        }
        throw new ForbiddenError('An agent key cannot do that. Use an admin key', 'admin_key_required')
      }

      const scopes = key.scopes ?? null
      const action = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
      if (grants(scopes, resource, action)) return next()

      if (resource === 'inboxes') {
        const inboxIds = scopedInboxIds(scopes)
        if (inboxIds.size > 0) {
          ;(req as any).scopedInboxIds = inboxIds
          return next()
        }
      }

      throw new ForbiddenError(`This API key needs the '${resource}:${action}' scope`)
    } catch (err) {
      next(err)
    }
  }
}

/** Only the platform key may manage organizations. */
export function requirePlatformKey(config: Pick<Config, 'platformKey'>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (isPlatformRequest(req)) return next()
    next(
      new ForbiddenError(
        config.platformKey
          ? 'Managing organizations needs the platform key'
          : 'This server has one organization. Set PIGEONS_PLATFORM_KEY to manage more',
        'platform_key_required',
      ),
    )
  }
}

/** For endpoints about the whole organization that share a scope agents also have. */
export function noAgentKeys(req: Request, _res: Response, next: NextFunction) {
  try {
    requireAdmin(req)
    next()
  } catch (err) {
    next(err)
  }
}
