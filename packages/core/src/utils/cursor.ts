import { and, eq, lt, or, type Column, type SQL } from 'drizzle-orm'

/** Newest first, by creation time and then id, so rows created in the same millisecond are never skipped. */
export function encodeCursor(row: { createdAt: string; id: string }): string {
  return `${row.createdAt}~${row.id}`
}

export function afterCursor(table: { createdAt: Column; id: Column }, cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined
  const [createdAt, id = ''] = cursor.split('~')
  return or(lt(table.createdAt, createdAt), and(eq(table.createdAt, createdAt), lt(table.id, id)))
}
