import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { createClient, type Client, type InStatement, type ResultSet } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import * as schema from './schema.js'
import type { Config } from '../config.js'
import { logError } from '../utils/log.js'

export type DB = LibSQLDatabase<typeof schema>

export function createDatabase(config: Config): DB {
  if (config.databaseUrl && config.databaseUrl.startsWith('postgres')) {
    throw new Error(
      'PostgreSQL support is not yet implemented. Omit PIGEONS_DATABASE_URL to use SQLite.',
    )
  }

  const url = config.databaseUrl ?? 'file:data/pigeons.db'
  if (!config.databaseUrl) mkdirSync('data', { recursive: true, mode: 0o700 })

  // The file holds every message. Other users of the machine have no business reading it. A new file is made here,
  // closed to others from the first moment, and SQLite gives the files it keeps beside it the same permissions
  if (url.startsWith('file:') && !url.includes(':memory:')) {
    const path = url.slice('file:'.length).split('?')[0]
    try {
      if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600))
    } catch {
      // The folder is missing or not writable: opening the database says so below
    }
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      try {
        if (existsSync(file)) chmodSync(file, 0o600)
      } catch {
        // Not ours to change, such as a file on a volume that another user owns
      }
    }
  }
  const client = createClient({ url })
  return drizzle(url.startsWith('file:') && !url.includes(':memory:') ? steady(client) : client, { schema })
}

/** How long a statement waits for another program that is using the file */
const BUSY_MS = 5000

/** How much of the room for writes that wait beside the file is kept once they are in it */
export const WAL_KEPT_BYTES = 64 << 20

/** How long statements may follow each other before everything else has its turn */
const TURN_MS = 20

/** Refusals that say something about the statement, and leave the connection as it was */
const ABOUT_THE_STATEMENT = /^SQLITE_(CONSTRAINT|ERROR|MISMATCH|RANGE|TOOBIG)/

/**
 * Makes it safe to share the file with other programs: a backup, or a person who looks into it.
 *
 * SQLite as it comes does not wait for them. A write that finds the file locked fails, and the library keeps it half
 * done. Everything written after it is then answered with success, is seen by this server, and is lost when it stops,
 * because SQLite stores nothing until that first write is finished. So a statement waits for its turn, readers and
 * writers do not block each other (WAL), and after a failure like that the connection is opened anew.
 *
 * A statement is also carried out at once, inside this process, so work that is one statement after another would
 * never let a request in. After some of it, the next answer comes only when everything else has had its turn.
 */
function steady(client: Client): Client {
  const [execute, batch] = [client.execute.bind(client), client.batch.bind(client)] as [(statement: InStatement) => Promise<ResultSet>, Client['batch']]
  // Statements of a file are carried out at once and in the order they are given, so these come before any other
  const settle = () => {
    // While a backup reads, everything written waits beside the file. SQLite keeps that room for good unless told
    for (const setting of [`PRAGMA busy_timeout = ${BUSY_MS}`, 'PRAGMA journal_mode = WAL', `PRAGMA journal_size_limit = ${WAL_KEPT_BYTES}`]) {
      execute(setting).catch((err) => logError('A setting of the database was refused', err))
    }
  }
  let since: number | null = null
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
  const guarded = <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) => async (...args: Args): Promise<Result> => {
    if (since === null) {
      since = performance.now()
      setImmediate(() => (since = null))
    }
    try {
      const result = await run(...args)
      if (since !== null && performance.now() - since > TURN_MS) await nextTurn()
      return result
    } catch (err) {
      if (!ABOUT_THE_STATEMENT.test(String((err as { code?: unknown }).code))) {
        // Nothing else is under way on it: a statement is finished before the next one is begun
        await client.reconnect()
        settle()
      }
      throw err
    }
  }
  settle()
  client.execute = guarded(execute) as Client['execute']
  client.batch = guarded(batch) as Client['batch']
  return client
}
