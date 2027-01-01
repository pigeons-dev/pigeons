import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { createClient } from '@libsql/client'
import { count, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { createDatabase, WAL_KEPT_BYTES } from '../db/index.js'
import { organizations } from '../db/schema.js'
import type { Config } from '../config.js'

// The file of the database, shared with another program: a backup, or a person who looks into it. A write that is
// answered with success has to be in the file, whatever that program does.

async function open() {
  const file = join(mkdtempSync(join(tmpdir(), 'pigeons-db-')), 'pigeons.db')
  const db = createDatabase({ databaseUrl: `file:${file}` } as Config)
  await migrate(db, { migrationsFolder: 'drizzle' })
  const add = (id: string) => db.insert(organizations).values({ id, name: 'x' }).then(() => 'stored', (err) => String(err.cause?.code ?? err.code))
  /** What is really in the file, seen by someone else */
  const inFile = async () => {
    const other = createClient({ url: `file:${file}` })
    try {
      return (await other.execute("select id from organizations where id <> 'org_default' order by id")).rows.map((row) => row.id)
    } finally {
      other.close()
    }
  }
  return { file, db, add, inFile }
}

describe('a database that another program uses too', () => {
  it('stores what is written after a write that failed', async () => {
    const { file, db, add, inFile } = await open()
    // Another program holds the file for longer than a statement waits
    const other = await createClient({ url: `file:${file}` }).transaction('write')
    await other.execute("update organizations set name = 'held'")
    expect(await add('a_refused')).toBe('SQLITE_BUSY')
    await expect(db.batch([db.insert(organizations).values({ id: 'b_refused', name: 'x' }), db.delete(organizations).where(eq(organizations.id, 'none'))])).rejects.toThrow()
    await other.commit()
    expect(await Promise.all(['c', 'd', 'e'].map(add))).toEqual(['stored', 'stored', 'stored'])
    expect(await inFile()).toEqual(['c', 'd', 'e'])
    // A refusal that is only about the statement changes nothing either
    expect(await add('c')).toMatch(/^SQLITE_CONSTRAINT/)
    expect(await add('f')).toBe('stored')
    expect(await inFile()).toEqual(['c', 'd', 'e', 'f'])
  })

  it('waits for its turn, and goes on reading while someone else writes', async () => {
    const { file, db, add, inFile } = await open()
    const script = join(file, '..', 'other.mjs')
    writeFileSync(script, `import { createClient } from ${JSON.stringify(import.meta.resolve('@libsql/client'))}
      const t = await createClient({ url: ${JSON.stringify(`file:${file}`)} }).transaction('write'); await t.execute("update organizations set name = 'held'"); console.log('holds')
      setTimeout(async () => { await t.commit(); process.exit() }, 800)`)
    const other = execFile(process.execPath, [script])
    await new Promise((resolve) => other.stdout!.once('data', resolve))
    // It is read from while the other one writes, and written to when the other one is done
    expect((await db.select({ n: count() }).from(organizations))[0].n).toBe(1)
    expect(await add('later')).toBe('stored')
    expect(await inFile()).toEqual(['later'])
  })

  it('gives the disk back after a backup held on to the file', async () => {
    const { file, db, add } = await open()
    // A backup reads for minutes, and nothing written meanwhile can go into the file until it is done
    const backup = await createClient({ url: `file:${file}` }).transaction('read')
    await backup.execute('select count(*) from organizations')
    const mb = 'x'.repeat(1 << 20)
    try {
      for (let i = 0; i < 5; i++) {
        await db.insert(organizations).values(Array.from({ length: WAL_KEPT_BYTES / 4 / (1 << 20) }, (_, j) => ({ id: `big_${i}_${j}`, name: mb })))
      }
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(WAL_KEPT_BYTES * 1.25)
      backup.close()
      expect(await add('after')).toBe('stored')
      expect(await add('and_after')).toBe('stored')
      expect(statSync(`${file}-wal`).size).toBeLessThanOrEqual(WAL_KEPT_BYTES)
    } finally {
      backup.close()
      rmSync(dirname(file), { recursive: true, force: true })
    }
  })
})
