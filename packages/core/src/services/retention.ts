import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, lt, ne, or, sql, type Column, type SQL } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import {
  agents, apiKeys, approvalLinks, approvals, attachments, auditLog, campaigns, contactRules, contacts, domains, emails, idempotencyKeys,
  inboxMessages, inboxes, jobs, messagePeople, organizations, outsideAgents, scheduledMessages, sendingCounters, sequenceEnrollments, sequenceSteps, sequences,
  slackApps, slackMessages, subscriptionTopics, suppressions, taskMessages, tasks, templates, threads, webhookDeliveries, webhooks,
} from '../db/schema.js'
import { breathe, deleteInParts, inParts, rowsIn, rowsOf } from '../db/batches.js'
import { inOrganization, oneOf } from '../db/scope.js'
import { audit } from './audit.js'
import { clearSentContent, dropAttachmentsOf, sweepAttachments } from './attachments.js'
import { hashedAddress, PROTECTION } from './sending.js'
import { FINISHED } from './tasks.js'
import { unseal } from '../middleware/idempotency.js'
import { NotFoundError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

// What Pigeons keeps, for how long, and how it is taken out again: old working records go by themselves, an
// organization can set how long its messages are kept, and a single message, a conversation or everything about one
// person can be deleted on request. The raw mail in S3 is the operator's: the server may only read that bucket, so
// its lifetime is set there, with a lifecycle rule.

const DAY = 24 * 60 * 60 * 1000
const before = (days: number) => new Date(Date.now() - days * DAY).toISOString()

/** Records the server only needs for a while: finished jobs, what was sent to webhooks, counts of past days, used links. */
export async function pruneRecords(db: DB, days: number): Promise<void> {
  const cutoff = before(days)
  const now = new Date().toISOString()
  // cross-organization, all of these: the operator sets one time for the whole server
  // A time of completion is only noted for jobs that ended, one way or the other
  await deleteInParts(db, jobs, lt(jobs.completedAt, cutoff))
  await deleteInParts(db, webhookDeliveries, lt(webhookDeliveries.createdAt, cutoff))
  // The pause for bounces counts over the last days, so those are never cleared
  await deleteInParts(db, sendingCounters, lt(sendingCounters.day, before(Math.max(days, PROTECTION.days + 1)).slice(0, 10)))
  // A link that has run out opens nothing
  await deleteInParts(db, approvalLinks, lt(approvalLinks.expiresAt, now))
  // A stored answer that has run out is never given again
  await deleteInParts(db, idempotencyKeys, lt(idempotencyKeys.expiresAt, now))
  // A message that was set for a later time, once it has gone or was taken back
  await deleteInParts(db, scheduledMessages, and(ne(scheduledMessages.status, 'scheduled'), lt(scheduledMessages.updatedAt, cutoff))!)
  // Files that went out that long ago keep their name and checksum, and no longer their content
  await clearSentContent(db, days)
  await sweepAttachments(db)
  // cross-organization: a webhook secret that was replaced signs nothing after its day, so it is not kept either
  await db.update(webhooks).set({ previousSecret: null, previousSecretExpiresAt: null }).where(lt(webhooks.previousSecretExpiresAt, now))
}

/** Sets the count of a conversation to what is left of it, and removes those nothing is left of. */
async function tidyThreads(db: DB, organizationId: string, threadIds: string[]): Promise<void> {
  const remaining = sql`(select count(*) from ${inboxMessages} where ${inboxMessages.organizationId} = ${threads.organizationId} and ${inboxMessages.inboxId} = ${threads.inboxId} and ${inboxMessages.threadId} = ${threads.id})`
  for (const ids of inParts([...new Set(threadIds)])) {
    await db.delete(threads).where(inOrganization(threads, organizationId, oneOf(threads.id, ids), sql`${remaining} = 0`))
    await db.update(threads).set({ messageCount: remaining }).where(inOrganization(threads, organizationId, oneOf(threads.id, ids)))
  }
}

/** Deletes messages that are older than their organization wants to keep them. */
export async function pruneMessages(db: DB): Promise<void> {
  const settings = await db
    .select({ id: organizations.id, days: organizations.messageRetentionDays })
    .from(organizations)
    .where(isNotNull(organizations.messageRetentionDays))
  for (const { id, days } of settings) {
    const cutoff = before(days!)
    // Mailbox by mailbox, as the messages are indexed
    for (const { inboxId } of await db.select({ inboxId: inboxes.id }).from(inboxes).where(inOrganization(inboxes, id))) {
      await deleteInParts(db, inboxMessages, inOrganization(inboxMessages, id, eq(inboxMessages.inboxId, inboxId), lt(inboxMessages.createdAt, cutoff)), async (gone) => {
        await tidyThreads(db, id, gone.flatMap(({ threadId }) => threadId ?? []))
        await dropAttachmentsOf(db, id, 'message', gone.map((message) => message.id))
      })
    }
    await deleteInParts(db, emails, inOrganization(emails, id, lt(emails.createdAt, cutoff)), (gone) => dropAttachmentsOf(db, id, 'email', gone.map((email) => email.id)))
    await deleteInParts(db, slackMessages, inOrganization(slackMessages, id, lt(slackMessages.createdAt, cutoff)))
    await deleteInParts(db, approvals, inOrganization(approvals, id, ne(approvals.status, 'pending'), lt(approvals.createdAt, cutoff)), (gone) =>
      dropAttachmentsOf(db, id, 'approval', gone.map((approval) => approval.id)),
    )
    // No index has the time of the last change: the tasks are looked at a stretch at a time
    await deleteInParts(
      db,
      tasks,
      inOrganization(tasks, id, inArray(tasks.state, FINISHED), lt(tasks.updatedAt, cutoff)),
      (gone) => db.delete(taskMessages).where(inOrganization(taskMessages, id, inArray(taskMessages.taskId, gone.map((task) => task.id)))).then(() => {}),
      { walk: true },
    )
  }
}

async function messageOf(db: DB, organizationId: string, inboxId: string, messageId: string) {
  const [message] = await db
    .select({ id: inboxMessages.id, threadId: inboxMessages.threadId })
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.id, messageId)))
    .limit(1)
  if (!message) throw new NotFoundError('Message', messageId)
  return message
}

/** Deletes one message. What it said is gone from the database; the log only keeps that it was deleted, and by whom. */
export async function deleteMessage(db: DB, organizationId: string, inboxId: string, messageId: string, actor: string) {
  const message = await messageOf(db, organizationId, inboxId, messageId)
  await db.delete(inboxMessages).where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, message.id)))
  if (message.threadId) await tidyThreads(db, organizationId, [message.threadId])
  await dropAttachmentsOf(db, organizationId, 'message', [message.id])
  await audit(db, organizationId, { actor, action: 'message.deleted', target: message.id })
  return { id: message.id, deleted: true }
}

/** Deletes a conversation and every message in it. */
export async function deleteThread(db: DB, organizationId: string, inboxId: string, threadId: string, actor: string) {
  const [thread] = await db.select({ id: threads.id }).from(threads).where(inOrganization(threads, organizationId, eq(threads.inboxId, inboxId), eq(threads.id, threadId))).limit(1)
  if (!thread) throw new NotFoundError('Thread', threadId)
  const removed = await db.delete(inboxMessages).where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.threadId, threadId))).returning({ id: inboxMessages.id })
  await db.delete(threads).where(inOrganization(threads, organizationId, eq(threads.id, threadId)))
  await dropAttachmentsOf(db, organizationId, 'message', removed.map((message) => message.id))
  await audit(db, organizationId, { actor, action: 'thread.deleted', target: threadId, detail: { messages: removed.length } })
  return { id: threadId, deleted: true, messages: removed.length }
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value ?? ''))

/** True for a row whose text holds the address somewhere. Not LIKE: an underscore in an address would match any letter. */
const holds = (column: Column, address: string): SQL => sql`instr(lower(${column}), ${address}) > 0`

/** True for a row whose list of addresses, stored as JSON, names this one. */
const lists = (column: Column, address: string): SQL => sql`(${column} is not null and exists (select 1 from json_each(${column}) where lower(value) = ${address}))`

/** The same for a list kept inside a JSON object, such as the recipients of a held message. */
const listsIn = (column: Column, path: string, address: string): SQL => sql`exists (select 1 from json_each(${column}, ${path}) where lower(value) = ${address})`

/** The text with this very address struck out. A longer address that ends or begins with it is left alone. */
export function struck(text: string, address: string): string {
  const lower = text.toLowerCase()
  let out = ''
  let from = 0
  for (let at = lower.indexOf(address); at !== -1; at = lower.indexOf(address, at + address.length)) {
    const before = lower[at - 1] ?? ' '
    const after = lower.slice(at + address.length, at + address.length + 2)
    if (/[a-z0-9._%+-]/.test(before) || /^([a-z0-9-]|\.[a-z0-9])/.test(after)) continue
    out += `${text.slice(from, at)}[erased]`
    from = at + address.length
  }
  return out + text.slice(from)
}

const names = (text: string | null, address: string): boolean => text !== null && struck(text, address) !== text

/**
 * Deletes stored answers that name the address. They are encrypted when the server has a key, so the database cannot
 * look into them, and each has to be read here. One that cannot be read any more is deleted as well.
 */
async function eraseAnswers(db: DB, organizationId: string, address: string): Promise<void> {
  const named = (row: { key: string; response: unknown }) => {
    try {
      return names(asText(unseal(row.response, row.key)), address)
    } catch {
      return true
    }
  }
  for (let after = ''; ; ) {
    const rows = await db
      .select({ key: idempotencyKeys.key, response: idempotencyKeys.response })
      .from(idempotencyKeys)
      .where(inOrganization(idempotencyKeys, organizationId, gt(idempotencyKeys.key, after)))
      .orderBy(asc(idempotencyKeys.key))
      .limit(100)
    const found = rows.filter(named).map((row) => row.key)
    if (found.length > 0) await db.delete(idempotencyKeys).where(inOrganization(idempotencyKeys, organizationId, inArray(idempotencyKeys.key, found)))
    if (rows.length < 100) return
    after = rows[rows.length - 1].key
  }
}

/**
 * Removes everything the organization holds about one address: the contact, the mail to and from it, held messages
 * and rules that name it. The address stays suppressed, as a hash, unless `keepContactable` is set: someone who asks
 * to be forgotten does not want the next campaign either.
 */
export async function erasePerson(db: DB, organizationId: string, input: string, opts: { keepContactable?: boolean }, actor: string) {
  const address = input.trim().toLowerCase()
  const counts = { contacts: 0, messages: 0, emails: 0, approvals: 0, rules: 0, rawMessagesLeftInStorage: 0 }

  const known = await db.select({ id: contacts.id }).from(contacts).where(inOrganization(contacts, organizationId, sql`lower(${contacts.email}) = ${address}`))
  if (known.length > 0) {
    const ids = known.map((contact) => contact.id)
    await db.delete(sequenceEnrollments).where(inOrganization(sequenceEnrollments, organizationId, inArray(sequenceEnrollments.contactId, ids)))
    await db.delete(contacts).where(inOrganization(contacts, organizationId, oneOf(contacts.id, ids)))
    counts.contacts = ids.length
  }

  const mail = await db
    .delete(inboxMessages)
    .where(
      inOrganization(
        inboxMessages,
        organizationId,
        // The envelope sender too: mail that a list or a service sent on for the person
        or(sql`lower(${inboxMessages.from}) = ${address}`, sql`lower(${inboxMessages.envelopeFrom}) = ${address}`, lists(inboxMessages.to, address), lists(inboxMessages.cc, address)),
      ),
    )
    .returning({ id: inboxMessages.id, threadId: inboxMessages.threadId, raw: inboxMessages.rawMimePath })
  counts.messages = mail.length
  counts.rawMessagesLeftInStorage = mail.filter((message) => message.raw).length
  await tidyThreads(db, organizationId, mail.flatMap(({ threadId }) => threadId ?? []))
  // Conversations that go on without this person no longer name them
  const named = await db.select({ id: threads.id, participants: threads.participants }).from(threads).where(inOrganization(threads, organizationId, holds(threads.participants, address)))
  for (const thread of named) {
    const participants = (thread.participants ?? []).filter((participant) => participant.email.toLowerCase() !== address)
    await db.update(threads).set({ participants }).where(inOrganization(threads, organizationId, eq(threads.id, thread.id)))
  }

  const sentTo = await db
    .delete(emails)
    .where(inOrganization(emails, organizationId, or(lists(emails.to, address), lists(emails.cc, address), lists(emails.bcc, address))))
    .returning({ id: emails.id })
  counts.emails = sentTo.length
  const held = await db
    .delete(approvals)
    .where(inOrganization(approvals, organizationId, or(lists(approvals.recipients, address), listsIn(approvals.message, '$.to', address), listsIn(approvals.message, '$.cc', address))))
    .returning({ id: approvals.id })
  counts.approvals = held.length
  counts.rules = (
    await db.delete(contactRules).where(inOrganization(contactRules, organizationId, eq(contactRules.matchType, 'address'), eq(contactRules.match, address))).returning({ id: contactRules.id })
  ).length

  // Records that name the address in passing: what was sent to webhooks, stored answers, and the log
  const sent = await db.select({ id: webhookDeliveries.id, text: webhookDeliveries.payload, answer: webhookDeliveries.responseBody }).from(webhookDeliveries).where(inOrganization(webhookDeliveries, organizationId, or(holds(webhookDeliveries.payload, address), holds(webhookDeliveries.responseBody, address))))
  for (const ids of inParts(sent.filter((row) => names(asText(row.text), address) || names(row.answer, address)).map((row) => row.id))) {
    await db.delete(webhookDeliveries).where(inOrganization(webhookDeliveries, organizationId, oneOf(webhookDeliveries.id, ids)))
  }
  await eraseAnswers(db, organizationId, address)
  const logged = await db
    .select({ id: auditLog.id, actor: auditLog.actor, target: auditLog.target, detail: auditLog.detail })
    .from(auditLog)
    .where(inOrganization(auditLog, organizationId, or(holds(auditLog.actor, address), holds(auditLog.target, address), holds(auditLog.detail, address))))
  for (const entry of logged) {
    const detail = entry.detail === null ? null : (JSON.parse(struck(JSON.stringify(entry.detail), address)) as Record<string, unknown>)
    const cleaned = { actor: struck(entry.actor, address), target: entry.target === null ? null : struck(entry.target, address), detail }
    await db.update(auditLog).set(cleaned).where(inOrganization(auditLog, organizationId, eq(auditLog.id, entry.id)))
  }

  // What was set to go to them later does not go
  const later = await db
    .delete(scheduledMessages)
    .where(inOrganization(scheduledMessages, organizationId, or(listsIn(scheduledMessages.message, '$.to', address), listsIn(scheduledMessages.message, '$.cc', address))))
    .returning({ id: scheduledMessages.id })
  // The files that went with any of it
  for (const [owner, gone] of [['message', mail], ['email', sentTo], ['approval', held], ['scheduled', later]] as const) {
    await dropAttachmentsOf(db, organizationId, owner, gone.map((row) => row.id))
  }

  const hash = hashedAddress(organizationId, address)
  const [suppressed] = await db.select().from(suppressions).where(inOrganization(suppressions, organizationId, inArray(suppressions.address, [address, hash]))).limit(1)
  if (suppressed && suppressed.address !== hash) {
    await db.update(suppressions).set({ address: hash, detail: null }).where(inOrganization(suppressions, organizationId, eq(suppressions.id, suppressed.id)))
  } else if (!suppressed && !opts.keepContactable) {
    await db.insert(suppressions).values({ id: generateId('suppression'), organizationId, address: hash, reason: 'manual', detail: 'erased' }).onConflictDoNothing()
  }

  await audit(db, organizationId, { actor, action: 'person.erased', target: hash.slice(0, 23), detail: counts })
  return { erased: true, suppressed: Boolean(suppressed) || !opts.keepContactable, ...counts }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Everything an organization can take with it. Credentials are left out: they are not its data, and a copy of them is a risk. */
const EXPORTED: Array<[string, SQLiteTable & { organizationId: Column }, string[]]> = [
  ['agents', agents, []],
  ['inboxes', inboxes, []],
  ['threads', threads, ['subjectKey']],
  ['messages', inboxMessages, ['rawMimePath', 'reviewNotifiedAt']],
  ['emails', emails, []],
  ['contacts', contacts, ['unsubscribeToken']],
  ['suppressions', suppressions, []],
  ['templates', templates, []],
  ['campaigns', campaigns, []],
  ['sequences', sequences, []],
  ['sequenceSteps', sequenceSteps, []],
  ['sequenceEnrollments', sequenceEnrollments, []],
  ['topics', subscriptionTopics, []],
  ['rules', contactRules, []],
  ['approvals', approvals, []],
  ['scheduled', scheduledMessages, []],
  // What was sent along, by name, size and checksum. The files themselves are not in the export
  ['attachments', attachments, ['content']],
  ['tasks', tasks, []],
  ['taskMessages', taskMessages, []],
  ['slackApps', slackApps, ['clientSecret', 'signingSecret', 'appToken', 'botToken', 'stateHash', 'stateExpiresAt']],
  ['slackMessages', slackMessages, []],
  ['outsideAgents', outsideAgents, ['keyHash', 'credential']],
  ['webhooks', webhooks, ['secret', 'previousSecret']],
  ['apiKeys', apiKeys, ['hash']],
  ['domains', domains, []],
  ['sendingCounters', sendingCounters, []],
  ['audit', auditLog, []],
]

/** Said in the export itself, so that nobody takes it for a complete backup. */
const LEFT_OUT = [
  'API keys, webhook secrets, Slack tokens and the keys of outside agents: create new ones where the data goes',
  'the original files of received mail and their attachments, which are in your S3 bucket',
  'work in progress: queued jobs, webhook deliveries, approval links and stored answers to repeated requests',
]

const PAGE = 500

/**
 * Writes an organization's data as one JSON document, a page of rows at a time, so that a large organization does
 * not have to fit in memory. `write` may wait for the reader to keep up.
 */
export async function exportOrganization(db: DB, organizationId: string, write: (text: string) => void | Promise<void>): Promise<void> {
  const [organization] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1)
  if (!organization) throw new NotFoundError('Organization', organizationId)
  await write(`{"exportedAt":${JSON.stringify(new Date().toISOString())},"organization":${JSON.stringify(organization)},"notIncluded":${JSON.stringify(LEFT_OUT)}`)
  for (const [name, table, hidden] of EXPORTED) {
    await write(`,${JSON.stringify(name)}:[`)
    let first = true
    // What is left out is not even read: files can be large
    const shown = Object.fromEntries(Object.entries(getTableColumns(table)).filter(([column]) => !['organizationId', ...hidden].includes(column)))
    // First only which rows, in the order they came, and then those rows a page at a time. Counting up to the next page
    // each time would read the table from its start again and again
    const all = (await rowsOf(db, table, inOrganization(table, organizationId))).sort((a, b) => a - b)
    for (const part of inParts(all, PAGE)) {
      const rows = (await db.select(shown).from(table).where(inOrganization(table, organizationId, rowsIn(part))).orderBy(sql`rowid`)) as Array<Record<string, unknown>>
      for (const row of rows) {
        await write(`${first ? '' : ','}${JSON.stringify(row)}`)
        first = false
      }
      await breathe()
    }
    await write(']')
  }
  await write('}')
}

/** The tables an export leaves out on purpose, with the reason. The test checks that every other table is exported. */
export const NOT_EXPORTED = new Map<SQLiteTable, string>([
  [messagePeople, 'taken from the messages, which are exported'],
  [jobs, 'work in progress'],
  [idempotencyKeys, 'stored answers that run out in a day'],
  [approvalLinks, 'hashes of links'],
  [webhookDeliveries, 'copies of events that are in the other tables'],
])
export const EXPORTED_TABLES = EXPORTED.map(([, table]) => table as SQLiteTable)
