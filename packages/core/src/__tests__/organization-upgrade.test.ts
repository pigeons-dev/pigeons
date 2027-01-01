import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createClient, type Client } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate as drizzleMigrate } from 'drizzle-orm/libsql/migrator'
import * as schema from '../db/schema.js'
import { migrate } from '../db/migrate.js'
import { hashApiKey } from '../utils/crypto.js'
import { singleConfig } from './helpers/multi-tenant.js'
import type { DB } from '../db/index.js'

const TABLES = ['api_keys', 'emails', 'contacts', 'templates', 'domains', 'inboxes', 'threads', 'inbox_messages', 'webhooks']
const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`

let client: Client
let db: DB
let before: Record<string, Array<Record<string, unknown>>>
const folder = mkdtempSync(join(tmpdir(), 'pigeons-upgrade-'))

async function read() {
  const rows: typeof before = {}
  for (const table of TABLES) {
    rows[table] = (await client.execute(`SELECT * FROM ${table} ORDER BY id`)).rows.map((row) => ({ ...row }))
  }
  return rows
}

async function insert(table: string, row: Record<string, unknown>) {
  const names = Object.keys(row)
  await client.execute({
    sql: `INSERT INTO ${table} (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    args: Object.values(row) as any,
  })
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  client = createClient({ url: ':memory:' })
  db = drizzle(client, { schema })

  // The database as 0.1.6 left it: only the migrations that release had
  cpSync('drizzle', folder, { recursive: true })
  const journal = join(folder, 'meta/_journal.json')
  const content = JSON.parse(readFileSync(journal, 'utf8'))
  content.entries = content.entries.filter((entry: { idx: number }) => entry.idx <= 6)
  writeFileSync(journal, JSON.stringify(content))
  await drizzleMigrate(db, { migrationsFolder: folder })

  const times = (minute: number) => ({ created_at: at(minute), updated_at: at(minute) })
  await insert('api_keys', { id: 'key_old', name: 'Old', prefix: 'pgn_oldoldol', hash: hashApiKey('pgn_old'), scopes: '["emails"]', ...times(0) })
  await insert('contacts', { id: 'ctc_1', email: 'person@example.com', ...times(0) })
  await insert('templates', { id: 'tpl_1', slug: 'welcome', name: 'W', subject: 'S', body: 'B', ...times(0) })
  await insert('domains', { id: 'dom_1', domain: 'example.com', region: 'us-east-1', capabilities: '{}', ...times(0) })
  await insert('webhooks', { id: 'whk_1', url: 'https://example.com', events: '[]', secret: 's', ...times(0) })
  await insert('emails', { id: 'msg_1', from: 'a@example.com', to: '["b@example.com"]', subject: 'S', ...times(0) })
  const inbox = (id: string, name: string, address: string, minute: number, status = 'active') =>
    insert('inboxes', { id, name, email_address: address, status, labels: '["vip"]', ...times(minute) })
  await inbox('inb_1', 'Support', 'support@example.com', 1)
  await inbox('inb_2', 'Support EU', 'support@example.org', 2, 'paused')
  await inbox('inb_3', 'Deleted', 'gone@example.com', 3, 'archived')
  await insert('threads', { id: 'thr_1', inbox_id: 'inb_1', last_message_at: at(1), message_count: 1, ...times(1) })
  await insert('inbox_messages', { id: 'imsg_1', inbox_id: 'inb_1', thread_id: 'thr_1', direction: 'inbound', from: 'p@example.com', to: '[]', ...times(1) })

  before = await read()
  await migrate(db, singleConfig)
})
afterAll(() => {
  rmSync(folder, { recursive: true })
  vi.restoreAllMocks()
})

describe('upgrading a database from before organizations', () => {
  it('keeps every row and value, and gives it to the Default organization', async () => {
    const after = await read()
    for (const table of TABLES) {
      expect(after[table].length, table).toBe(before[table].length)
      after[table].forEach((row, i) => {
        expect(row, table).toMatchObject(before[table][i])
        expect(row.organization_id, table).toBe('org_default')
      })
    }
  })

  it('makes old keys admin keys with the scopes they had', async () => {
    const [key] = await db.select().from(schema.apiKeys)
    expect(key).toMatchObject({ kind: 'admin', agentId: null, scopes: ['emails'] })
  })

  it('gives each inbox an agent, except deleted ones', async () => {
    const agents = await db.select().from(schema.agents)
    const boxes = await db.select().from(schema.inboxes)
    const handleOf = (inbox: string) =>
      agents.find((agent) => agent.id === boxes.find((box) => box.id === inbox)!.agentId)?.handle
    expect([handleOf('inb_1'), handleOf('inb_2'), handleOf('inb_3')]).toEqual(['support', 'support-example-org', undefined])
    expect(agents.find((agent) => agent.handle === 'support')).toMatchObject({ name: 'Support', labels: ['vip'], status: 'active' })
  })

  it('does nothing more at the next start', async () => {
    const agents = await db.select().from(schema.agents)
    await migrate(db, singleConfig)
    expect(await db.select().from(schema.agents)).toEqual(agents)
  })
})
