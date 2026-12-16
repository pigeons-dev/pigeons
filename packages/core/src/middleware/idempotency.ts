import { createHash } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { eq, lt } from 'drizzle-orm'
import { idempotencyKeys } from '../db/schema.js'
import { AppError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export function createIdempotencyMiddleware(db: DB) {
  setInterval(() => {
    db.delete(idempotencyKeys)
      .where(lt(idempotencyKeys.expiresAt, new Date().toISOString()))
      .run()
      .catch(() => {})
  }, 5 * 60 * 1000).unref()

  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['idempotency-key'] as string | undefined
    if (!key || !MUTATING_METHODS.has(req.method)) return next()
    if (key.length > 255) return next(new ValidationError('Idempotency-Key must be at most 255 characters'))

    const scopedKey = `${(req as any).apiKey.id}:${key}`
    // A key belongs to one request. The same key on a different endpoint or body must not replay the old response.
    const requestHash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl}\n${JSON.stringify(req.body ?? null)}`)
      .digest('hex')

    const [existing] = await db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, scopedKey))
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
      res.status(existing.statusCode).json(existing.response)
      return
    }

    const originalJson = res.json.bind(res)
    res.json = function (body: any) {
      db.insert(idempotencyKeys)
        .values({
          key: scopedKey,
          requestHash,
          response: body,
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
