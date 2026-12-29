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

export function isPlatformRequest(req: Request): boolean {
  return (req as any).platform === true
}
