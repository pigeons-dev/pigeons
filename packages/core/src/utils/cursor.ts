import { and, eq, lt, or, type Column, type SQL } from 'drizzle-orm'

/** How many rows a list returns: what was asked for, between 1 and 100, and 25 when that is not a number. */
export function pageSize(asked: unknown): number {
  const size = typeof asked === 'number' ? asked : typeof asked === 'string' && /^\d+$/.test(asked.trim()) ? Number(asked) : NaN
  return Number.isInteger(size) && size >= 1 ? Math.min(size, 100) : 25
}

/** Newest first, by creation time and then id, so rows created in the same millisecond are never skipped. */
export function encodeCursor(row: { createdAt: string; id: string }): string {
  return `${row.createdAt}~${row.id}`
}

export function afterCursor(table: { createdAt: Column; id: Column }, cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined
  const [createdAt, id = ''] = cursor.split('~')
  return or(lt(table.createdAt, createdAt), and(eq(table.createdAt, createdAt), lt(table.id, id)))
}
