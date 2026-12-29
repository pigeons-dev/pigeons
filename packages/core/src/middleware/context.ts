import type { Request, Response } from 'express'
import type { InferSelectModel } from 'drizzle-orm'
import type { apiKeys } from '../db/schema.js'
import { ForbiddenError } from '../utils/errors.js'

export type ApiKeyRow = InferSelectModel<typeof apiKeys>

/** The organization key a request was made with. The platform key has no organization, so it is refused here. */
export function apiKeyOf(req: Request): ApiKeyRow {
  const key = (req as any).apiKey as ApiKeyRow | undefined
  if (!key) throw new ForbiddenError('This endpoint needs an organization key, not the platform key', 'admin_key_required')
  return key
}

/** The organization a request acts on: always the one its API key belongs to. */
export function organizationOf(req: Request): string {
  return apiKeyOf(req).organizationId
}

/** Who made a request, as the audit log names them. */
export function actorOf(req: Request): string {
  return `key:${apiKeyOf(req).id}`
}

/** The agent behind an agent key, or null for an admin key. */
export function callingAgent(req: Request): string | null {
  const key = apiKeyOf(req)
  return key.kind === 'agent' ? key.agentId : null
}

/** For endpoints where an operator decides. An agent key is refused, whatever it asks. */
export function requireAdmin(req: Request): void {
  if (apiKeyOf(req).kind === 'agent') throw new ForbiddenError('An agent key cannot do that. Use an admin key', 'admin_key_required')
}

export function isPlatformRequest(req: Request): boolean {
  return (req as any).platform === true
}

/** Requests of one key that are held open at the same time */
const MAX_WAITING = 20
const waiting = new Map<string, number>()

/**
 * How long a request may wait for news, from its `wait` parameter, and whether the caller hung up. A key with too many
 * waiting requests gets its next answers at once.
 */
export function waitFor(req: Request, res: Response): { waitSeconds: number; closed: () => boolean } {
  let closed = false
  res.on('close', () => (closed = true))
  const asked = Number(req.query.wait) || 0
  const { id } = apiKeyOf(req)
  const open = waiting.get(id) ?? 0
  if (asked <= 0 || open >= MAX_WAITING) return { waitSeconds: 0, closed: () => closed }

  waiting.set(id, open + 1)
  res.on('close', () => {
    const left = (waiting.get(id) ?? 1) - 1
    if (left > 0) waiting.set(id, left)
    else waiting.delete(id)
  })
  return { waitSeconds: asked, closed: () => closed }
}
