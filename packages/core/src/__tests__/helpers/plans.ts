import { createRequire } from 'node:module'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { afterAll, expect } from 'vitest'

// Runs with every test file. SQLite works inside the server, so a query that reads a whole table of messages stops
// everybody for as long as that takes, and no test notices: their tables are small. This asks SQLite how it would
// answer each query the tests make the server run, and fails for one that goes through everything an organization has.
//
// It sees queries that name an organization, which is nearly all of them. The few that do not are in large.test.ts.

/** Tables that grow with use, without end */
const GROWING =
  /^(SCAN|SEARCH) (emails|jobs|threads|inbox_messages|webhook_deliveries|idempotency_keys|contacts|tasks|task_messages|attachments|audit_log|approvals|slack_messages|sequence_enrollments|scheduled_messages|message_people)\b/

/** Allowed to read everything, each for a reason */
const ALLOWED: Array<[RegExp, string]> = [
  [/^delete from "\w+" where "\w+"\."organization_id" = \?$/, 'deleting an organization'],
  [/^select rowid from "\w+" where "\w+"\."organization_id" = \?( limit \?)?$/, 'an export, which then reads part by part'],
  [/json_each|instr\(lower\("(audit_log|webhook_deliveries|threads)"/, 'erasing a person: it looks everywhere, and is rare'],
  [/^update "sequence_enrollments" .*"current_step_id" = \?/, 'changing the steps of a sequence, which is rare'],
  [/ and false\)/, 'an empty list of ids, for which SQLite reads nothing'],
  [/^update "tasks" set "state"/, 'deleting an agent ends its tasks, which is rare'],
]

/** These tests look into every table themselves */
const LOOKS = /(data|organization-isolation|a2a)\.test\.ts$/
const WHOLE = /^select .* from "\w+" where "\w+"\."organization_id" = \?$/

const require = createRequire(import.meta.url)
const Database = createRequire(require.resolve('@libsql/client'))('libsql')
const kept = Database.prototype as { prepare(sql: string): unknown; asked?: Set<string> }

const asked = (kept.asked ??= new Set<string>())
const prepare = kept.prepare
kept.prepare = function (sql: string) {
  asked.add(sql)
  return prepare.call(this, sql)
}

afterAll(async () => {
  kept.prepare = prepare
  // A database of its own: asking on the one in use would stand in the way of what the tests do there
  const client = createClient({ url: ':memory:' })
  await migrate(drizzle(client), { migrationsFolder: 'drizzle' })
  const wasteful: string[] = []
  for (const sql of asked) {
    if (!/^\s*(select|update|delete)/i.test(sql) || !/"organization_id" = \?/.test(sql)) continue
    if (WHOLE.test(sql) && LOOKS.test(expect.getState().testPath ?? '')) continue
    // Null for a table that only a test makes
    const answer = await client.execute({ sql: `explain query plan ${sql}`, args: Array((sql.match(/\?/g) ?? []).length).fill(1) }).catch(() => null)
    const plan = (answer?.rows ?? []).map((row) => String(row.detail))
    const sorted = plan.some((step) => step.includes('TEMP B-TREE FOR ORDER BY'))
    // With a limit and in the order of an index it stops as soon as it has enough
    const stops = / limit \?/.test(sql) && !sorted
    const all = plan.filter((step) => GROWING.test(step) && (step.startsWith('SCAN') || (/\(organization_id=\?( AND inbox_id=\?)?( AND direction=\?)?\)$/.test(step) && !stops)))
    if (all.length > 0 && !ALLOWED.some(([statement]) => statement.test(sql))) wasteful.push(`${all.join(', ')}: ${sql.slice(0, 1500)}`)
  }
  expect(wasteful, 'These queries read everything an organization has. Add an index, or ask for less').toEqual([])
})
