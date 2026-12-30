import { sql, type SQL } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { namingRows } from './scope.js'
import type { DB } from './index.js'

// SQLite works inside this process, and while it does nothing else happens: a statement that takes a minute stops the
// whole server for a minute. So whatever may touch very many rows does it in small parts, and lets go in between.

const LISTED = 10_000
const PART = 500

/** Lets everything that waits have its turn: requests, timers and connections. */
export const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export function inParts<T>(all: T[], size = PART): T[][] {
  const parts: T[][] = []
  for (let at = 0; at < all.length; at += size) parts.push(all.slice(at, at + size))
  return parts
}

/** A list of row numbers, written into the statement: they are integers from the database, and there may be many. */
export const rowsIn = (rows: number[]): SQL => namingRows(sql.raw(`rowid in (${rows.map((row) => Math.trunc(Number(row))).join(',')})`))

/** The row numbers of what matches, at most `limit` of them. The caller says which organization in `where`. */
export async function rowsOf(db: DB, table: SQLiteTable, where: SQL, limit?: number): Promise<number[]> {
  // cross-organization: `where` names the organization, or the caller says why there is none
  const rows = await db.select({ row: sql<number>`rowid` }).from(table).where(where).limit(limit ?? -1)
  return rows.map(({ row }) => row)
}

/** Deletes everything that matches, some hundred rows at a time. `each` is told which part was deleted. */
export async function deleteInParts<T extends SQLiteTable>(db: DB, table: T, where: SQL, each?: (gone: Array<T['$inferSelect']>) => Promise<void>): Promise<void> {
  for (;;) {
    const found = await rowsOf(db, table, where, LISTED)
    for (const part of inParts(found)) {
      // The plus keeps SQLite from searching by the condition, when it already has the rows
      const which = sql`${rowsIn(part)} and +(${where})`
      // cross-organization: the same condition again, for a row that changed in the meantime
      if (each) await each((await db.delete(table).where(which).returning()) as Array<T['$inferSelect']>)
      else await db.delete(table).where(which)
      await breathe()
    }
    if (found.length < LISTED) return
  }
}
