import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import * as schema from './schema.js'
import type { Config } from '../config.js'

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

  return drizzle(client, { schema })
}
