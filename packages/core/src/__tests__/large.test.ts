import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { eq, sql } from 'drizzle-orm'
import { createDatabase, type DB } from '../db/index.js'
import { deleteInParts, FIRST_PART, STEP_MS } from '../db/batches.js'
import { migrate } from '../db/migrate.js'
import { attachments, emails, inboxes, inboxMessages, jobs, messagePeople, organizations, taskMessages, tasks, threads, type MessageAuthentication } from '../db/schema.js'
import { listMessages } from '../services/inbox-service.js'
import { VERIFIED, verification } from '../services/policy.js'
import { exportOrganization, pruneMessages, pruneRecords } from '../services/retention.js'
import { noteSubjects, resolveThread } from '../services/threading.js'
import { resumeJobs } from '../workers/queue.js'
import type { Config } from '../config.js'

// What a server is like after a year. A run over several days showed it: with some ten thousand messages, the daily
// clean-up held the server still for ten minutes, and every answer had become slower. How each query is answered is
// checked with every test, see helpers/plans.ts. Here is the rest: queries over all organizations, and long work.

const OLD = '2020-01-01T00:00:00.000Z'
const MESSAGES = 12_000
const PER_THREAD = 3
/** As text: a number is handed to SQLite as a decimal, and `i / 3.0` is not a whole number */
const THIRD = sql.raw(`(i / ${PER_THREAD})`)
let db: DB
let folder: string

const count = async (table: Parameters<DB['$count']>[0]) => db.$count(table)
const planOf = async (query: string) => (await db.all<{ detail: string }>(sql.raw(`explain query plan ${query}`))).map((step) => step.detail).join(', ')

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'pigeons-large-'))
  db = createDatabase({ databaseUrl: `file:${join(folder, 'large.db')}` } as Config)
  await migrate(db, {} as Config)
  await db.update(organizations).set({ messageRetentionDays: 30 })
  await db.insert(inboxes).values({ id: 'inb_1', organizationId: 'org_default', name: 'A', emailAddress: 'a@example.com' })
  const n = sql.raw(`with recursive n(i) as (select 0 union all select i + 1 from n where i < ${MESSAGES - 1})`)
  // Every second conversation is old, and in the newest of the old ones one message is not
  await db.run(sql`insert into threads (id, organization_id, inbox_id, subject, participants, message_count, last_message_at, created_at, updated_at)
    ${n} select 'thr_' || i, 'org_default', 'inb_1', 'Re: Order ' || i, '[{"email":"p' || i || '@Customer.example"}]', ${PER_THREAD}, ${OLD}, ${OLD}, ${OLD} from n where i < ${MESSAGES / PER_THREAD}`)
  await db.run(sql`insert into inbox_messages (id, organization_id, inbox_id, direction, "from", "to", subject, text, thread_id, created_at, updated_at)
    ${n} select 'inm_' || i, 'org_default', 'inb_1', 'inbound', 'p' || ${THIRD} || '@Customer.example', '["a@example.com"]', 'Order', 'text',
      'thr_' || ${THIRD}, case when ${THIRD} % 2 = 0 and i <> 0 then ${OLD} else ${new Date().toISOString()} end, ${OLD} from n`)
  await db.run(sql`insert into jobs (id, organization_id, type, payload, status, run_at, completed_at, created_at, updated_at)
    ${n} select 'job_' || i, 'org_default', 'webhook.deliver', '{}', 'completed', ${OLD}, ${OLD}, ${OLD}, ${OLD} from n`)
  return () => rmSync(folder, { recursive: true, force: true })
})

/** The longest time that nothing else had its turn */
let watch: ReturnType<typeof setInterval>
function watched() {
  let last = performance.now()
  let turns = 0
  let longest = 0
  watch = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
    turns++
  }, 1)
  return () => ({ turns, longest })
}
afterEach(() => clearInterval(watch))

describe('a server with a lot of mail', () => {
  it('notes the subjects of conversations from before that was stored, and then finds them', async () => {
    await noteSubjects(db)
    expect(await db.$count(threads, sql`${threads.subjectKey} is null`)).toBe(0)
    const answer = await resolveThread(db, 'org_default', 'inb_1', { subject: 'AW: Order 3999', from: 'P3999@customer.example', to: ['a@example.com'] })
    expect(answer).toEqual({ threadId: 'thr_3999', isNew: false })
    const [{ updatedAt }] = await db.select({ updatedAt: threads.updatedAt }).from(threads).where(eq(threads.id, 'thr_3999'))
    expect(updatedAt).toBe(OLD)
  })

  it('writes an export with every row once, in order, while others have their turn', async () => {
    const seen = watched()
    let text = ''
    await exportOrganization(db, 'org_default', (part) => void (text += part))
    const all = JSON.parse(text)
    expect(all.messages.map(({ id }: { id: string }) => id)).toEqual(Array.from({ length: MESSAGES }, (_, i) => `inm_${i}`))
    expect(all.threads).toHaveLength(MESSAGES / PER_THREAD)
    expect(all.threads[0]).not.toHaveProperty('subjectKey')
    expect(seen().turns).toBeGreaterThan(10)
  })

  it('clears what is old in small parts, and lets others have their turn in between', async () => {
    const seen = watched()
    await pruneRecords(db, 30)
    await pruneMessages(db)
    // 24 parts of jobs and 12 of messages, at the least
    expect(seen().turns).toBeGreaterThan(20)

    expect(await count(jobs)).toBe(0)
    expect(await count(inboxMessages)).toBe(MESSAGES / 2 + 1)
    // The first conversation keeps the one message that is not old, and the others of its kind are gone
    expect(await count(threads)).toBe(MESSAGES / PER_THREAD / 2 + 1)
    expect(await db.select({ total: threads.messageCount }).from(threads).where(eq(threads.id, 'thr_0'))).toEqual([{ total: 1 }])
    expect(await count(messagePeople)).toBe((MESSAGES / 2 + 1) * 2)
  })

  it('can be backed up while it runs, and the copy finds the same mail', async () => {
    // The way the documentation says. Rows were deleted by now, and a copy like this one numbers them anew
    const [file, copy] = ['large.db', 'copy.db'].map((name) => join(folder, name))
    const other = createClient({ url: `file:${file}` })
    await other.execute(`vacuum into '${copy}'`)
    other.close()
    const copied = createDatabase({ databaseUrl: `file:${copy}` } as Config)
    await migrate(copied, {} as Config)
    const find = async (from: DB) => (await listMessages(from, 'org_default', 'inb_1', { q: 'p3999' })).data.map(({ id }) => id).sort()
    expect(await find(copied)).toEqual(['inm_11997', 'inm_11998', 'inm_11999'])
    expect(await find(db)).toEqual(await find(copied))
    expect(await copied.$count(messagePeople)).toBe(await count(messagePeople))
  })

  it('does not read the files to say which there are', async () => {
    // SQLite steps through a file to reach the column after it, so there must be none
    const columns = await db.all<{ name: string }>(sql`select name from pragma_table_info('attachments') order by cid`)
    expect(columns.at(-1)).toEqual({ name: 'content' })
    expect(columns).toHaveLength(10)
  })

  it('keeps the files of before, in their order, when the table is written anew', async () => {
    const old = createClient({ url: ':memory:' })
    const run = async (migration: string) => {
      for (const statement of readFileSync(join('drizzle', migration), 'utf8').split('--> statement-breakpoint')) await old.execute(statement)
    }
    await old.execute('create table emails (id text)')
    await run('0016_attachments.sql')
    await old.execute("create index attachments_content_idx on attachments (owner_type, created_at) where content is not null")
    for (const id of ['z', 'a', 'm']) await old.execute({ sql: `insert into attachments values (?, 'org_1', 'email', 'msg_1', ?, 'text/plain', 3, 'sum', ?, ?)`, args: [id, `${id}.txt`, id === 'm' ? null : Buffer.from(id), OLD] })
    const all = async () => (await old.execute('select id, organization_id, owner_type, owner_id, filename, content_type, size, sha256, hex(content) as content, created_at from attachments order by rowid')).rows.map((row) => ({ ...row }))
    const before = await all()
    await run('0022_attachments_with_the_content_last.sql')
    expect(before.map(({ id }) => id)).toEqual(['z', 'a', 'm'])
    expect(await all()).toEqual(before)
    const indexes = "select sql from sqlite_master where type = 'index' and tbl_name = 'attachments' and sql is not null order by name"
    expect((await old.execute(indexes)).rows.map((row) => row.sql)).toEqual((await db.all<{ sql: string }>(sql.raw(indexes))).map((row) => row.sql))
  })

  it('checks again before it deletes a row that changed in the meantime', async () => {
    await db.insert(jobs).values(Array.from({ length: 600 }, (_, i) => ({ id: `job_c${i}`, organizationId: 'org_default', type: 'x', payload: {}, status: 'completed' as const, completedAt: OLD })))
    let first = true
    await deleteInParts(db, jobs, sql`${jobs.completedAt} < '2021'`, async () => {
      if (first) await db.update(jobs).set({ completedAt: null, status: 'pending' }).where(eq(jobs.id, 'job_c599'))
      first = false
    })
    expect((await db.select({ id: jobs.id }).from(jobs)).map(({ id }) => id)).toEqual(['job_c599'])
    await db.delete(jobs)
  })

  it('answers a request in the middle of many statements in a row', async () => {
    const seen = watched()
    for (let i = 0; i < 20_000; i++) await db.select({ id: inboxes.id }).from(inboxes).where(eq(inboxes.id, 'inb_1'))
    expect(seen().turns).toBeGreaterThan(3)
  })

  it('finds what a crash left behind without going through all mail', async () => {
    await db.insert(emails).values([
      { id: 'msg_cut', organizationId: 'org_default', from: 'a@example.com', to: ['b@example.com'], subject: 'S', status: 'sending' },
      { id: 'msg_again', organizationId: 'org_default', from: 'a@example.com', to: ['b@example.com'], subject: 'S', status: 'sending' },
      { id: 'msg_sent', organizationId: 'org_default', from: 'a@example.com', to: ['b@example.com'], subject: 'S', status: 'sent' },
    ])
    await db.insert(jobs).values({ id: 'job_1', organizationId: 'org_default', type: 'send_email', payload: { emailId: 'msg_again' }, status: 'pending' })
    await resumeJobs(db)
    expect(await db.select({ id: emails.id, status: emails.status }).from(emails).orderBy(emails.id)).toEqual([
      { id: 'msg_again', status: 'sending' },
      { id: 'msg_cut', status: 'failed' },
      { id: 'msg_sent', status: 'sent' },
    ])
  })

  it.each([
    ['an API key by its hash', `select * from api_keys where hash = 'x'`, 'api_keys_hash_idx'],
    ['an email by the id of SES', `select * from emails where ses_message_id = 'x'`, 'emails_ses_message_idx'],
    ['a message by the id of SES', `select * from inbox_messages where ses_message_id = 'x' and direction = 'outbound'`, 'inbox_messages_ses_message_idx'],
    ['the jobs that are due', `select distinct organization_id from jobs where status = 'pending' and run_at <= 'x' and type not in ('a', 'b')`, 'jobs_due_idx'],
    ['jobs that ended long ago', `select rowid from jobs where completed_at < 'x' limit 5`, 'jobs_completed_idx'],
    ['old webhook deliveries', `select rowid from webhook_deliveries where created_at < 'x' limit 5`, 'webhook_deliveries_created_idx'],
    ['answers that ran out', `select rowid from idempotency_keys where expires_at < 'x' limit 5`, 'idempotency_keys_expires_idx'],
    ['files whose content can go', `select rowid from attachments where owner_type = 'email' and content is not null and created_at < 'x'`, 'attachments_content_idx'],
    ['emails that were on their way', `select id from emails where status = 'sending'`, 'emails_sending_idx'],
    ['conversations without a key', `select id from threads where subject_key is null and subject is not null limit 5`, 'threads_without_key_idx'],
  ])('finds %s with an index, over all organizations', async (_what, query, index) => {
    expect(await planOf(query)).toContain(index)
  })

  it('goes through files and tasks a stretch at a time, where no index says which can go', async () => {
    // On the multi-day run, the clean-up read every file and every task in one statement each, and the server stood
    // still for seconds, every day and after every start
    const n = sql.raw(`with recursive n(i) as (select 0 union all select i + 1 from n where i < 2999)`)
    await db.run(sql`insert into attachments (id, organization_id, owner_type, owner_id, filename, content_type, size, sha256, created_at, content)
      ${n} select 'att_' || i, 'org_default', 'message', case when i < 2000 then 'inm_gone' || i else 'inm_11999' end, 'a.txt', 'text/plain', 1, 'sum', ${new Date().toISOString()}, x'61' from n`)
    await db.run(sql`insert into tasks (id, organization_id, context_id, from_agent_id, to_agent_id, state, summary, created_at, updated_at)
      ${n} select 'tsk_' || i, 'org_default', 'ctx', 'agt_a', 'agt_b', case when i % 2 = 0 then 'completed' else 'working' end, 'S', ${OLD}, ${OLD} from n where i < 2000`)
    await db.run(sql`insert into task_messages (id, organization_id, task_id, agent_id, text, created_at)
      ${n} select 'tsm_' || i, 'org_default', 'tsk_' || (i % 2000), 'agt_a', 'T', ${OLD} from n`)

    const statements: string[] = []
    const client = (db as unknown as { $client: Client }).$client
    const [execute, batch] = [client.execute, client.batch]
    const sqlOf = (statement: unknown) => (typeof statement === 'string' ? statement : (statement as { sql: string }).sql)
    client.execute = ((statement: unknown, ...rest: unknown[]) => (statements.push(sqlOf(statement)), (execute as (...args: unknown[]) => unknown)(statement, ...rest))) as typeof client.execute
    client.batch = ((all: unknown[], ...rest: unknown[]) => (statements.push(...all.map(sqlOf)), (batch as (...args: unknown[]) => unknown)(all, ...rest))) as typeof client.batch
    try {
      await pruneRecords(db, 30)
      await pruneMessages(db)
    } finally {
      Object.assign(client, { execute, batch })
    }

    const whole: string[] = []
    for (const statement of new Set(statements.filter((text) => /"(attachments|tasks|task_messages)"/.test(text)))) {
      const args = Array((statement.match(/\?/g) ?? []).length).fill(1)
      const plan = (await client.execute({ sql: `explain query plan ${statement}`, args })).rows.map((row) => String(row.detail))
      const reads = plan.filter((step) => /^SCAN (attachments|tasks|task_messages)\b/.test(step) || /^SEARCH (attachments|tasks) USING INDEX \w+ \(organization_id=\?( AND owner_type=\?)?\)$/.test(step))
      if (reads.length > 0) whole.push(`${reads.join(', ')}: ${statement.slice(0, 300)}`)
    }
    expect(whole).toEqual([])
    // What can go is gone, and nothing else
    expect(await db.$count(attachments)).toBe(1000)
    expect(await db.$count(tasks)).toBe(1000)
    expect(await db.$count(taskMessages, sql`${taskMessages.taskId} in (select id from tasks)`)).toBe(await db.$count(taskMessages))
    expect(await db.$count(taskMessages)).toBe(1500)
  })

  it('starts with a small part, and makes parts larger while quick and smaller after one that holds the database too long', async () => {
    await db.insert(jobs).values(Array.from({ length: 1000 }, (_, i) => ({ id: `job_p${i}`, organizationId: 'org_default', type: 'x', payload: {}, status: 'completed' as const, completedAt: OLD })))
    const sizes: number[] = []
    await deleteInParts(db, jobs, sql`${jobs.completedAt} < '2021'`, async (gone) => {
      if (sizes.push(gone.length) === 3) await new Promise((resolve) => setTimeout(resolve, STEP_MS * 1.5))
    })
    expect(sizes[0]).toBe(FIRST_PART)
    expect(sizes[1]).toBeGreaterThan(sizes[0])
    expect(sizes[3]).toBe(sizes[2] / 2)
    expect(sizes.reduce((all, size) => all + size)).toBe(1000)
    expect(await db.$count(jobs, sql`${jobs.id} like 'job_p%'`)).toBe(0)
  })
})

describe('whether a sender is confirmed', () => {
  const values = [undefined, 'PASS', 'FAIL', 'GRAY'] as const
  const cases = values.flatMap((dmarc) => values.flatMap((spf) => [undefined, true, false].map((spfAligned) => ({ dmarc, spf, spfAligned }))))

  it('is the same in the database as in the code, for everything SES can say', async () => {
    const all: Array<MessageAuthentication | null> = [null, ...(cases as MessageAuthentication[])]
    await db.delete(inboxMessages)
    await db.insert(inboxMessages).values(all.map((authentication, i) => ({ id: `inm_v${i}`, organizationId: 'org_default', inboxId: 'inb_1', direction: 'inbound' as const, from: 'x@example.com', to: ['a@example.com'], authentication })))
    const confirmed = await db.select({ id: inboxMessages.id }).from(inboxMessages).where(VERIFIED).orderBy(sql`rowid`)
    expect(confirmed.map(({ id }) => id)).toEqual(all.flatMap((authentication, i) => (verification(authentication) === 'passed' ? [`inm_v${i}`] : [])))
  })

  it('and who a mailbox knows follows its messages, whichever way they change', async () => {
    await db.delete(inboxMessages)
    expect(await count(messagePeople)).toBe(0)
    await db.insert(inboxMessages).values({ id: 'inm_p', organizationId: 'org_default', inboxId: 'inb_1', direction: 'outbound', from: 'a@example.com', to: ['One@example.com', 'one@example.com'], cc: ['two@example.com'] })
    const people = () => db.select({ address: messagePeople.address, kind: messagePeople.kind, at: messagePeople.createdAt }).from(messagePeople).orderBy(messagePeople.address)
    expect((await people()).map(({ address, kind }) => [address, kind])).toEqual([['one@example.com', 'to'], ['two@example.com', 'to']])
    await db.update(inboxMessages).set({ createdAt: OLD })
    expect((await people()).map(({ at }) => at)).toEqual([OLD, OLD])
    await db.delete(inboxMessages)
    expect(await people()).toEqual([])
  })
})
