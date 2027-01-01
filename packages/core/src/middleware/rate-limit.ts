import type { Request, Response, NextFunction } from 'express'
import { RateLimitError } from '../utils/errors.js'

interface RateLimitStore {
  count: number
  resetAt: number
}

/**
 * Limits requests per API key, or per caller address without one. `organizationMax` also limits all keys of one
 * organization together, so an organization cannot raise its limit by creating more keys.
 */
export function rateLimit(opts: { windowMs?: number; max?: number; organizationMax?: number } = {}) {
  const windowMs = opts.windowMs ?? 1000
  const max = opts.max ?? 100
  const store = new Map<string, RateLimitStore>()

  setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of store) {
      if (entry.resetAt <= now) store.delete(key)
    }
  }, 60_000).unref()

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now()
    const count = (key: string) => {
      let entry = store.get(key)
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs }
        store.set(key, entry)
      }
      entry.count++
      return entry
    }

    const apiKey = (req as any).apiKey as { id: string; organizationId: string } | undefined
    const entry = count(apiKey?.id ?? req.ip ?? 'anonymous')
    const organization = opts.organizationMax && apiKey ? count(apiKey.organizationId) : null

    res.setHeader('X-RateLimit-Limit', max)
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - entry.count))
    res.setHeader('X-RateLimit-Reset', Math.ceil(entry.resetAt / 1000))

    if (entry.count > max || (organization && organization.count > opts.organizationMax!)) {
      return next(new RateLimitError())
    }

    next()
  }
}
