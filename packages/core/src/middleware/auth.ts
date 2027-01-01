import type { Request, Response, NextFunction } from 'express'
import { eq } from 'drizzle-orm'
import { agents, apiKeys, inboxes, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { hashApiKey, sameSecret } from '../utils/crypto.js'
import { AppError, AuthError, ForbiddenError } from '../utils/errors.js'
import { grants, scopedInboxIds, type ScopeResource } from '../utils/scopes.js'
import { isPlatformRequest, requireAdmin, type ApiKeyRow } from './context.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/** Requests with a wrong key that one address may make in a minute before it is told to wait */
const MAX_FAILED = 30
const MINUTE = 60_000
/** How long a key that worked is remembered, so that its owner is not held up by someone else's wrong keys */
const REMEMBERED_MS = 24 * 60 * MINUTE
const MAX_REMEMBERED = 10_000
/** Addresses with wrong keys that are counted at a time. Someone with many addresses must not fill the memory */
const MAX_COUNTED = 50_000

export function createAuthMiddleware(
  db: DB,
  config: Pick<Config, 'platformKey'> = {},
  /** `carriesOthers`: a door such as /mcp, where every request is a POST whatever it asks for. A key that only reads is let in, and is held to reading by each request it then makes */
  opts: { carriesOthers?: boolean } = {},
) {
  // A key cannot be guessed, but every wrong one costs a lookup. An address that keeps sending wrong keys is told to
  // wait before anything is looked up. Behind a proxy all callers share an address (unless PIGEONS_TRUST_PROXY is
  // set), so a key that worked lately is still let through: one caller's wrong keys must not lock out the others.
  const failed = new Map<string, { count: number; resetAt: number }>()
  const worked = new Map<string, number>()
  setInterval(() => {
    const now = Date.now()
    for (const [address, entry] of failed) if (entry.resetAt <= now) failed.delete(address)
    for (const [hash, until] of worked) if (until <= now) worked.delete(hash)
  }, MINUTE).unref()

  const tooMany = (address: string) => {
    const entry = failed.get(address)
    return entry !== undefined && entry.resetAt > Date.now() && entry.count >= MAX_FAILED
  }
  const wrong = (address: string, message?: string) => {
    const now = Date.now()
    const entry = failed.get(address)
    if (entry && entry.resetAt > now) entry.count++
    else {
      if (!entry && failed.size >= MAX_COUNTED) failed.delete(failed.keys().next().value!)
      failed.set(address, { count: 1, resetAt: now + MINUTE })
    }
    return new AuthError(message)
  }
  const wait = () => new AppError('rate_limit_error', 'Too many requests with a wrong API key came from this address. Try again in a minute', 'too_many_failed_attempts', 429)

  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const address = req.ip ?? 'unknown'
      const token = req.headers['x-api-key'] as string | undefined
      if (!token || !token.startsWith('pgn_')) {
        if (tooMany(address)) throw wait()
        throw wrong(address, token ? undefined : 'Missing x-api-key header')
      }

      if (config.platformKey && sameSecret(token, config.platformKey)) {
        ;(req as any).platform = true
        return next()
      }

      const hash = hashApiKey(token)
      if (tooMany(address) && !((worked.get(hash) ?? 0) > Date.now())) throw wait()
      // cross-organization: the key itself says which organization the request belongs to
      const [key] = await db.select().from(apiKeys).where(eq(apiKeys.hash, hash)).limit(1)
      if (!key) throw wrong(address)
      if (key.expiresAt && new Date(key.expiresAt) < new Date()) throw wrong(address, 'API key has expired')
      if (worked.size >= MAX_REMEMBERED) worked.delete(worked.keys().next().value!)
      worked.set(hash, Date.now() + REMEMBERED_MS)
      if (key.readOnly && !opts.carriesOthers && req.method !== 'GET' && req.method !== 'HEAD') {
        throw new ForbiddenError('This API key only reads. Use a key that may change things', 'read_only_key')
      }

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
