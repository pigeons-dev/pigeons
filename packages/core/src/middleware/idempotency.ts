import { createHash } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { eq, inArray, lt } from 'drizzle-orm'
import { idempotencyKeys } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { isPlatformRequest, apiKeyOf } from './context.js'
import { DONE, type Claim } from '../services/claims.js'
import { decryptSecret, encryptSecret, encryptionEnabled, isEncrypted } from '../utils/secret-box.js'
import { AppError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/** Responses from these paths contain a new API key, which is shown once and never stored, so they are not kept */
const NEVER_STORED = /^\/(api-keys|organizations)(\/|$)|^\/agents\/[^/]+\/a2a(\/|$)|^\/webhooks\/[^/]+\/rotate-secret$/

/**
 * Requests that send a message before they are answered. They are noted first: when the server is killed in between, the
 * same request must not send it a second time. Other requests only write to the database.
 */
const SENDS = /^\/(agents|inboxes)\/[^/]+\/messages(\/[^/]+\/forward)?$/
/** The status of a request that was begun and has no answer */
const BEGUN = 0

const context = (key: string) => `idempotency:${key}`

/** Some answers hold a secret, such as that of a new webhook, so they are kept encrypted like the secret itself. */
const seal = (body: unknown, key: string) => (encryptionEnabled() ? { sealed: encryptSecret(JSON.stringify(body), context(key)) } : body)

/** The answer as it was given. Throws when it was encrypted with a key that this server no longer has. */
export function unseal(stored: unknown, key: string): unknown {
  const sealed = (stored as { sealed?: unknown } | null)?.sealed
  return typeof sealed === 'string' && isEncrypted(sealed) ? JSON.parse(decryptSecret(sealed, context(key)).value) : stored
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Whether an answer is the answer to the request, and so the one to give again. A refusal for a limit and an error
 * of the server are about that moment: kept, they would be repeated for a day to a caller that tries again as told.
 */
export const storable = (status: number) => status < 500 && status !== 429

/** Requests that are being carried out. The same one sent again meanwhile has no answer to be given yet */
const inProgress = new Set<string>()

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

    // Checked and noted in one step, before anything is awaited: two copies that arrive together would otherwise
    // both find nothing stored, and both be carried out
    if (inProgress.has(scopedKey)) {
      return next(
        new AppError('idempotency_error', 'A request with this Idempotency-Key is still being carried out. Try again shortly', 'request_in_progress', 409),
      )
    }
    inProgress.add(scopedKey)
    let stored: Promise<unknown> = Promise.resolve()
    res.on('close', () => void stored.finally(() => inProgress.delete(scopedKey)))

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
      if (existing.statusCode === BEGUN) {
        return next(
          new AppError(
            'idempotency_error',
            'An earlier attempt at this request got no answer, so the message may have gone out. Look for it before you send it with another Idempotency-Key',
            'request_interrupted',
            409,
          ),
        )
      }
      if (existing.statusCode !== DONE) {
        res.status(existing.statusCode).json(unseal(existing.response, scopedKey))
        return
      }
    }

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    // It did its work and the server stopped before the answer was stored: it goes on, and is answered as the first time
    ;(req as any).claim = { key: scopedKey, requestHash, expiresAt, held: existing?.statusCode === DONE } satisfies Claim
    const sends = SENDS.test(req.path)
    if (sends) await db.insert(idempotencyKeys).values({ organizationId, key: scopedKey, requestHash, response: {}, statusCode: BEGUN, expiresAt }).onConflictDoNothing()

    const originalJson = res.json.bind(res)
    res.json = function (body: any) {
      if (storable(res.statusCode)) {
        const answer = { response: seal(body, scopedKey), statusCode: res.statusCode }
        stored = db
          .insert(idempotencyKeys)
          .values({ organizationId, key: scopedKey, requestHash, expiresAt, ...answer })
          .onConflictDoUpdate({ target: idempotencyKeys.key, set: answer, setWhere: inArray(idempotencyKeys.statusCode, [BEGUN, DONE]) })
          .run()
          .catch(() => {})
      } else if (sends) {
        // Refused for the moment. The same request may be tried again
        stored = db
          .delete(idempotencyKeys)
          .where(inOrganization(idempotencyKeys, organizationId, eq(idempotencyKeys.key, scopedKey), eq(idempotencyKeys.statusCode, BEGUN)))
          .run()
          .catch(() => {})
      }
      return originalJson(body)
    }

    next()
  }
}
