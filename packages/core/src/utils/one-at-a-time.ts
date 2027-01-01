const queues = new Map<string, Promise<unknown>>()

/**
 * Runs work with the same key one after the other. A limit is counted before something is sent and only grows after
 * it, so requests that arrive together would all find room. The server is one process, so a queue in memory is enough.
 */
export function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve()
  const mine = before.then(work, work)
  const settled = mine.catch(() => {})
  queues.set(key, settled)
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return mine
}
