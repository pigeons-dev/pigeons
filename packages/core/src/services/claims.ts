import { and, eq, sql } from 'drizzle-orm'
import { idempotencyKeys, organizations } from '../db/schema.js'
import type { DB } from '../db/index.js'

// Taking a message or a task works once, and whoever comes later is told that it is taken. When the server is killed
// after it stored that and before it stored its answer, the one who took it would be told the same, and nobody would do
// the work. So what a request did is noted in the same step that does it, and the same request is then answered again.

/** The status of a request that did its work, and whose answer was not stored */
export const DONE = 1

/** A request with an Idempotency-Key, for work that notes it. `held` when this same request already did the work. */
export interface Claim {
  key: string
  requestHash: string
  expiresAt: string
  held: boolean
}

/** Goes into a batch directly after the statement that does the work, and notes the request when that changed a row. */
export const noteClaim = (db: DB, organizationId: string, claim: Claim) =>
  db
    .insert(idempotencyKeys)
    .select(
      db
        .select({
          key: sql<string>`${claim.key}`.as('key'),
          organizationId: organizations.id,
          response: sql<unknown>`'{}'`.as('response'),
          requestHash: sql<string>`${claim.requestHash}`.as('request_hash'),
          statusCode: sql<number>`${sql.raw(String(DONE))}`.as('status_code'),
          createdAt: sql<string>`${new Date().toISOString()}`.as('created_at'),
          expiresAt: sql<string>`${claim.expiresAt}`.as('expires_at'),
        })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), sql`changes() > 0`)),
    )
    .onConflictDoNothing()
