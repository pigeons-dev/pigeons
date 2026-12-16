import { describe, it, expect, beforeEach } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import * as schema from '../db/schema.js'
import { ensureApiKey } from '../services/api-key-service.js'
import { hashApiKey } from '../utils/crypto.js'
import type { DB } from '../db/index.js'

let db: DB

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema })
  await migrate(db, { migrationsFolder: 'drizzle' })
})

describe('ensureApiKey', () => {
  it('generates a key on the first start and returns it once', async () => {
    const first = await ensureApiKey(db)
    expect(first.created).toBe(true)
    expect(first.key).toMatch(/^pgn_/)

    const second = await ensureApiKey(db)
    expect(second).toEqual({ key: '', created: false })
    expect(await db.select().from(schema.apiKeys)).toHaveLength(1)
  })

  it('registers a preset key without returning it, and only once', async () => {
    const preset = 'pgn_0123456789abcdefghijklmnopqrstuvwxyzABCDEF'
    expect(await ensureApiKey(db, preset)).toEqual({ key: '', created: false })
    expect(await ensureApiKey(db, preset)).toEqual({ key: '', created: false })

    const keys = await db.select().from(schema.apiKeys)
    expect(keys).toHaveLength(1)
    expect(keys[0].hash).toBe(hashApiKey(preset))
    expect(keys[0].scopes).toBeNull()
  })
})
