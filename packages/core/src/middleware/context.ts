import type { Request, Response } from 'express'
import type { InferSelectModel } from 'drizzle-orm'
import type { apiKeys } from '../db/schema.js'
import type { Claim } from '../services/claims.js'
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

/** The request itself, when it carries an Idempotency-Key, for work that has to know its own request again */
export function claimOf(req: Request): Claim | undefined {
  return (req as any).claim as Claim | undefined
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

/** Requests of one key that are held open at the same time, and of all keys of one organization together */
const MAX_WAITING = 20
const MAX_WAITING_ORGANIZATION = 100
const waiting = new Map<string, number>()

let stopping = false
/** Answers every waiting request with what there is, which is nothing yet. For a server that is about to stop: whoever waits asks again. */
export function endWaits(): void {
  stopping = true
}
export const isStopping = (): boolean => stopping

/**
 * How long a request may wait for news, from its `wait` parameter, and whether the caller hung up. A key with too many
 * waiting requests gets its next answers at once.
 */
export function waitFor(req: Request, res: Response): { waitSeconds: number; closed: () => boolean } {
  let closed = false
  res.on('close', () => (closed = true))
  const asked = Number(req.query.wait) || 0
  const { id, organizationId } = apiKeyOf(req)
  // A request that waits asks the database twice a second. More keys must not mean more of that without end
  const counted = [id, `all:${organizationId}`]
  const [open, openForAll] = counted.map((key) => waiting.get(key) ?? 0)
  if (stopping || asked <= 0 || open >= MAX_WAITING || openForAll >= MAX_WAITING_ORGANIZATION) return { waitSeconds: 0, closed: () => closed }

  for (const key of counted) waiting.set(key, (waiting.get(key) ?? 0) + 1)
  res.on('close', () => {
    for (const key of counted) {
      const left = (waiting.get(key) ?? 1) - 1
      if (left > 0) waiting.set(key, left)
      else waiting.delete(key)
    }
  })
  return { waitSeconds: asked, closed: () => closed || stopping }
}
