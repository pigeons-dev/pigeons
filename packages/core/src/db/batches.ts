import { sql, type SQL } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { namingRows } from './scope.js'
import type { DB } from './index.js'

// SQLite works inside this process, and while it does nothing else happens: a statement that takes a minute stops the
// whole server for a minute. So whatever may touch very many rows does it in small parts, and lets go in between.

const LISTED = 10_000
const PART = 500
/** The first part of some work. A row can take milliseconds, a message with its search index and attachments */
export const FIRST_PART = 25

/** How long one part of a long piece of work may hold the database. Rows differ in size, so parts are made to fit it */
export const STEP_MS = 50

/** Lets everything that waits have its turn: requests, timers and connections. */
export const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export function inParts<T>(all: T[], size = PART): T[][] {
  const parts: T[][] = []
  for (let at = 0; at < all.length; at += size) parts.push(all.slice(at, at + size))
  return parts
}

/** A size of part that starts small, grows while parts are quick, and becomes smaller after one that took too long. */
export function pace(first: number, largest: number) {
  let size = first
  return {
    get size() {
      return size
    },
    async timed<T>(run: () => Promise<T>): Promise<T> {
      const from = performance.now()
      const result = await run()
      const took = performance.now() - from
      if (took > STEP_MS) size = Math.max(1, Math.floor(size / 2))
      else if (took < STEP_MS / 4) size = Math.min(largest, size * 2)
      return result
    },
  }
}

/** A list of row numbers, written into the statement: they are integers from the database, and there may be many. */
export const rowsIn = (rows: number[]): SQL => namingRows(sql.raw(`rowid in (${rows.map((row) => Math.trunc(Number(row))).join(',')})`))

/** The row numbers of what matches, at most `limit` of them. The caller says which organization in `where`. */
export async function rowsOf(db: DB, table: SQLiteTable, where: SQL, limit?: number): Promise<number[]> {
  // cross-organization: `where` names the organization, or the caller says why there is none
  const rows = await db.select({ row: sql<number>`rowid` }).from(table).where(where).limit(limit ?? -1)
  return rows.map(({ row }) => row)
}

export interface InParts {
  /**
   * For a condition that no index answers, which SQLite could only answer by reading the whole table at once. The
   * table is then looked at a stretch of rows at a time instead.
   */
  walk?: boolean
}

/** Deletes everything that matches, a part at a time. `each` is told which part was deleted. */
export async function deleteInParts<T extends SQLiteTable>(db: DB, table: T, where: SQL, each?: (gone: Array<T['$inferSelect']>) => Promise<void>, opts: InParts = {}): Promise<void> {
  await inPartsOf(
    db,
    table,
    where,
    async (which) => {
      // cross-organization: `which` has the condition again, for a row that changed in the meantime
      if (each) await each((await db.delete(table).where(which).returning()) as Array<T['$inferSelect']>)
      // cross-organization: the same
      else await db.delete(table).where(which)
    },
    opts,
  )
}

/**
 * Does `act` for everything that matches, a part at a time. `which` names the rows of the part, and repeats the
 * condition for a row that changed in the meantime. Once done, a row must no longer match, or it is found again.
 */
export async function inPartsOf(db: DB, table: SQLiteTable, where: SQL, act: (which: SQL) => Promise<unknown>, opts: InParts = {}): Promise<void> {
  const part = pace(FIRST_PART, PART)
  const handle = async (found: number[]) => {
    for (let at = 0; at < found.length; ) {
      const rows = found.slice(at, at + part.size)
      at += rows.length
      // The plus keeps SQLite from searching by the condition, when it already has the rows
      await part.timed(() => act(sql`${rowsIn(rows)} and +(${where})`))
      await breathe()
    }
  }
  if (!opts.walk) {
    for (;;) {
      const found = await rowsOf(db, table, where, LISTED)
      await handle(found)
      if (found.length < LISTED) return
    }
  }
  await inStretches(
    db,
    table,
    // cross-organization: `where` names the organization, or the caller says why there is none
    async (stretch) => (await db.select({ row: sql<number>`rowid` }).from(sql`${table} not indexed`).where(sql`${stretch} and (${where})`)).map(({ row }) => row),
    handle,
  )
}

/**
 * Goes through a table in the order its rows came, a stretch of rows at a time, whatever their organization: `find`
 * is given the condition for one stretch and is timed, `use` is given what it found and is not. For a table an index
 * does not help with, or for reading all of one kind of row without first listing them, which for a large
 * organization is a long statement of its own. SQLite must find the stretch by the row numbers: with an index for the
 * organization it would read all the organization's rows for each stretch.
 */
export async function inStretches<T>(db: DB, table: SQLiteTable, find: (stretch: SQL) => Promise<T>, use: (found: T) => Promise<unknown>): Promise<void> {
  // cross-organization: only how far the table goes
  const [{ last }] = await db.select({ last: sql<number | null>`max(rowid)` }).from(table)
  const stretch = pace(LISTED / 10, LISTED)
  for (let from = 0; last !== null && from < last; ) {
    const to = from + stretch.size
    // Naming the rows keeps `inOrganization` from searching by the organization
    const found = await stretch.timed(() => find(namingRows(sql.raw(`rowid > ${Math.trunc(from)} and rowid <= ${Math.trunc(to)}`))))
    from = to
    await use(found)
    await breathe()
  }
}
