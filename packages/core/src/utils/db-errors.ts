/** Whether a write failed because a unique index already holds the value, optionally naming the column it is on. */
export function isUniqueViolation(err: unknown, column?: string): boolean {
  for (let current = err as any; current; current = current.cause) {
    const message = String(current.message ?? '')
    if (message.includes('UNIQUE constraint failed')) return !column || message.includes(column)
  }
  return false
}
