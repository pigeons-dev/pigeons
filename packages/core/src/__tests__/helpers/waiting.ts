import type * as Context from '../../middleware/context.js'

/** The requests that a server under test holds open at this moment, and how many it ever held at the same time. */
export const waiting = { open: 0, most: 0 }

/** For `vi.mock('../middleware/context.js', ...)`: everything as it is, and counted. */
export function countWaiting(context: typeof Context): typeof Context {
  return {
    ...context,
    waitFor(req, res) {
      const wait = context.waitFor(req, res)
      if (wait.waitSeconds > 0) {
        waiting.most = Math.max(waiting.most, ++waiting.open)
        res.on('close', () => waiting.open--)
      }
      return wait
    },
  }
}
