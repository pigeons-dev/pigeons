import { AppError } from './errors.js'

/**
 * Lets a few pieces of heavy work run at a time, and one for each owner, so that one organization cannot take
 * every place. What cannot run yet waits its turn. When too many of an owner wait already, the next is told to
 * come back: a queue without an end is memory without an end.
 */
export function gate(opts: { atOnce: number; waitingEach: number }) {
  let running = 0
  const busy = new Set<string>()
  const waiting = new Map<string, Array<() => void>>()

  const next = () => {
    for (const [owner, queue] of waiting) {
      if (running >= opts.atOnce) return
      if (busy.has(owner)) continue
      const start = queue.shift()
      if (queue.length === 0) waiting.delete(owner)
      if (start) {
        running++
        busy.add(owner)
        start()
      }
    }
  }

  return async function run<T>(owner: string, work: () => Promise<T>): Promise<T> {
    if (running < opts.atOnce && !busy.has(owner)) {
      running++
      busy.add(owner)
    } else {
      const queue = waiting.get(owner) ?? []
      if (queue.length >= opts.waitingEach) {
        throw new AppError('rate_limit_error', 'Too many of these requests are waiting at this moment. Try again in a few seconds', 'busy', 429)
      }
      waiting.set(owner, queue)
      await new Promise<void>((resolve) => queue.push(resolve))
    }
    try {
      return await work()
    } finally {
      running--
      busy.delete(owner)
      next()
    }
  }
}
