/**
 * Logs an unexpected error. A failed query carries its values, which can be the text of a message or a key, so for
 * those only the reason is written down.
 */
export function logError(what: string, err: unknown): void {
  const failedQuery = typeof err === 'object' && err !== null && 'query' in err && 'params' in err
  if (!failedQuery) {
    console.error(`${what}:`, err)
    return
  }
  const { cause, query } = err as { cause?: unknown; query: unknown }
  console.error(`${what}: ${cause instanceof Error ? cause.message : 'a query failed'} in ${String(query).slice(0, 200)}`)
}
