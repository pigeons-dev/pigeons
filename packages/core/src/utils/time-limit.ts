import { createContext, Script } from 'node:vm'

const script = new Script('work()')

/**
 * Runs `work` for at most `ms` milliseconds, and answers with `otherwise` when it takes longer. For patterns that
 * run over text from strangers: some texts make a pattern try so many ways that the whole server would stand still.
 */
export function withTimeLimit<T>(ms: number, work: () => T, otherwise: T): T {
  try {
    return script.runInContext(createContext({ work }), { timeout: ms }) as T
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return otherwise
    throw err
  }
}
