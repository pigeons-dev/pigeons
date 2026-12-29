import type { Request } from 'express'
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
