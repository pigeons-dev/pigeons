import { desc, eq, lt } from 'drizzle-orm'
import { deleteInParts } from '../db/batches.js'
import { auditLog, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

export interface AuditEntry {
  /** `key:<id>`, `person:<email>` or `system` */
  actor: string
  action: string
  agentId?: string | null
  target?: string | null
  /** Ids and outcomes only. Message text does not belong here */
  detail?: Record<string, unknown>
}

let last = 0

/** Every entry gets its own millisecond, so the log always reads in the order things happened. */
function nextTime(): string {
  last = Math.max(Date.now(), last + 1)
  return new Date(last).toISOString()
}

export async function audit(db: DB, organizationId: string, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({ id: generateId('auditEntry'), organizationId, createdAt: nextTime(), ...entry })
}

export async function listAudit(
  db: DB,
  organizationId: string,
  opts: { limit?: number; cursor?: string; agentId?: string; action?: string } = {},
) {
  const limit = pageSize(opts.limit)
  const rows = await db
    .select()
    .from(auditLog)
    .where(
      inOrganization(
        auditLog,
        organizationId,
        opts.agentId ? eq(auditLog.agentId, opts.agentId) : undefined,
        opts.action ? eq(auditLog.action, opts.action) : undefined,
        afterCursor(auditLog, opts.cursor),
      ),
    )
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(limit + 1)
  const data = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data, has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

export async function pruneAudit(db: DB, days: number): Promise<void> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString()
  // The operator sets one retention time for the whole server. One organization after the other, as the log is indexed
  for (const { id } of await db.select({ id: organizations.id }).from(organizations)) {
    await deleteInParts(db, auditLog, inOrganization(auditLog, id, lt(auditLog.createdAt, cutoff)))
  }
}
