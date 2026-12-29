import { createHash } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { eq, lt } from 'drizzle-orm'
import { idempotencyKeys } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { isPlatformRequest, apiKeyOf } from './context.js'
import { decryptSecret, encryptSecret, encryptionEnabled, isEncrypted } from '../utils/secret-box.js'
import { AppError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/** Responses from these paths contain a new API key, which is shown once and never stored, so they are not kept */
const NEVER_STORED = /^\/(api-keys|organizations)(\/|$)|^\/agents\/[^/]+\/a2a(\/|$)/

const context = (key: string) => `idempotency:${key}`

/** Some answers hold a secret, such as that of a new webhook, so they are kept encrypted like the secret itself. */
const seal = (body: unknown, key: string) => (encryptionEnabled() ? { sealed: encryptSecret(JSON.stringify(body), context(key)) } : body)

function unseal(stored: unknown, key: string): unknown {
  const sealed = (stored as { sealed?: unknown } | null)?.sealed
  return typeof sealed === 'string' && isEncrypted(sealed) ? JSON.parse(decryptSecret(sealed, context(key)).value) : stored
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export function createIdempotencyMiddleware(db: DB) {
  setInterval(() => {
    db.delete(idempotencyKeys)
      // cross-organization: expired entries are cleared for everyone
      .where(lt(idempotencyKeys.expiresAt, new Date().toISOString()))
      .run()
      .catch(() => {})
  }, 5 * 60 * 1000).unref()

  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['idempotency-key'] as string | undefined
    if (!key || !MUTATING_METHODS.has(req.method)) return next()
    if (key.length > 255) return next(new ValidationError('Idempotency-Key must be at most 255 characters'))

    if (isPlatformRequest(req) || NEVER_STORED.test(req.path)) return next()

    const { id: apiKeyId, organizationId } = apiKeyOf(req)
    const scopedKey = `${apiKeyId}:${key}`
    // A key belongs to one request. The same key on a different endpoint or body must not replay the old response.
    const requestHash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl}\n${JSON.stringify(req.body ?? null)}`)
      .digest('hex')

    const [existing] = await db
      .select()
      .from(idempotencyKeys)
      .where(inOrganization(idempotencyKeys, organizationId, eq(idempotencyKeys.key, scopedKey)))
      .limit(1)

    if (existing) {
      if (existing.requestHash && existing.requestHash !== requestHash) {
        return next(
          new AppError(
            'idempotency_error',
            'This Idempotency-Key was already used for a different request',
            'idempotency_key_reused',
            422,
          ),
        )
      }
      res.status(existing.statusCode).json(unseal(existing.response, scopedKey))
      return
    }

    const originalJson = res.json.bind(res)
    res.json = function (body: any) {
      db.insert(idempotencyKeys)
        .values({
          organizationId: organizationId,
          key: scopedKey,
          requestHash,
          response: seal(body, scopedKey),
          statusCode: res.statusCode,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
        .onConflictDoNothing()
        .run()
        .catch(() => {})
      return originalJson(body)
    }

    next()
  }
}
