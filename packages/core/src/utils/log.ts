/**
 * Logs an unexpected error. A failed query carries its values, which can be the text of a message or a key, so for
 * those only the reason is written down.
 */
/**
 * An error from SES or Slack can quote the address it is about. The log keeps the domain, which is enough to find the
 * cause, and not the person.
 */
export const withoutAddresses = (text: string) => text.replace(/[^\s<>()"',;:@/]{1,64}@((?:[a-z0-9-]+\.)+[a-z]{2,})/gi, '***@$1')

export function logError(what: string, err: unknown): void {
  const failedQuery = typeof err === 'object' && err !== null && 'query' in err && 'params' in err
  if (!failedQuery) {
    const text = err instanceof Error ? (err.stack ?? err.message) : typeof err === 'string' ? err : JSON.stringify(err)
    console.error(`${what}: ${withoutAddresses(String(text))}`)
    return
  }
  const { cause, query } = err as { cause?: unknown; query: unknown }
  console.error(`${what}: ${cause instanceof Error ? cause.message : 'a query failed'} in ${String(query).slice(0, 200)}`)
}
