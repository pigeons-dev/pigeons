import { Router } from 'express'
import { eq, sql } from 'drizzle-orm'
import { emails } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { countEmail } from '../services/counters.js'
import { fireWebhooks } from '../services/webhook-service.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const PIXEL = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
)

const FLOOD_WINDOW_MS = 1000
const FLOOD_MAX = 100

export function createTrackingRoutes(db: DB, config: Config): Router {
  const router = Router()

  const hits = new Map<string, { count: number; resetAt: number }>()
  setInterval(() => {
    const now = Date.now()
    for (const [address, entry] of hits) if (entry.resetAt <= now) hits.delete(address)
  }, 60_000).unref()

  function isFlooding(address: string): boolean {
    const now = Date.now()
    let entry = hits.get(address)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + FLOOD_WINDOW_MS }
      hits.set(address, entry)
    }
    return ++entry.count > FLOOD_MAX
  }

  router.get('/:emailId', async (req, res) => {
    res.setHeader('Content-Type', 'image/gif')
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private')
    res.setHeader('Pragma', 'no-cache')
    res.end(PIXEL)

    // The pixel is always served. A caller far above normal use is just not counted, so it cannot inflate
    // open counts or keep the database busy.
    if (isFlooding(req.ip ?? 'unknown')) return

    try {
      const { emailId } = req.params

      const [email] = await db
        .select()
        .from(emails)
        // cross-organization: the pixel's address carries only the email id
        .where(eq(emails.id, emailId))
        .limit(1)

      if (!email || !email.trackOpens) return

      const now = new Date().toISOString()
      // Added to in the database: a mail program can fetch the pixel twice in the same moment, and only one is the first
      const [{ openCount }] = await db
        .update(emails)
        .set({ openCount: sql`${emails.openCount} + 1`, lastOpenedAt: now, firstOpenedAt: sql`coalesce(${emails.firstOpenedAt}, ${now})` })
        .where(inOrganization(emails, email.organizationId, eq(emails.id, email.id)))
        .returning({ openCount: emails.openCount })

      if (openCount === 1) {
        for (const count of countEmail(db, email.organizationId, email.tags, 'opened')) await count
        await fireWebhooks(db, email.organizationId, 'email.opened', {
          email_id: email.id,
          opened_at: now,
        })
      }
    } catch {
      // Tracking failures must never break the pixel response
    }
  })

  return router
}
