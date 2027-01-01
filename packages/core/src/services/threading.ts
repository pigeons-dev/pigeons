import { randomBytes } from 'node:crypto'
import { eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { inboxMessages, threads } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

const MAX_REFERENCES = 20

/** A message id as mail programs write it. Ids come from other people's mail and go into the headers of an answer */
export const isMessageId = (value: unknown): value is string => typeof value === 'string' && /^<[^<>\s]{1,250}>$/.test(value)

export function buildReferences(parentReferences: string[], parentMessageId: string): string[] {
  const chain = [...parentReferences.filter(isMessageId), parentMessageId]
  if (chain.length <= MAX_REFERENCES) return chain
  return [chain[0], ...chain.slice(-(MAX_REFERENCES - 1))]
}

/** The chain as one header. When it is too long for one, the first and the latest are what mail programs go by. */
export function referencesHeader(references: string[]): string {
  const room = 980
  let latest = references.slice(1)
  while (latest.length > 0 && [references[0], ...latest].join(' ').length > room) latest = latest.slice(1)
  const line = [references[0], ...latest].join(' ')
  return line.length <= room ? line : references[references.length - 1]
}

/** The SES id inside a Message-ID that SES wrote, or null for any other. */
export const sesIdOf = (messageId: string): string | null => /^<([0-9a-z-]{20,100})@[a-z0-9-]+\.amazonses\.com>$/i.exec(messageId)?.[1] ?? null

// Thread-Index: 22-byte base (6 bytes timestamp + 16 bytes GUID), base64-encoded
// Child messages append 5-byte blocks for each reply level
export function generateThreadIndex(parentThreadIndex?: string): string {
  if (!parentThreadIndex) {
    const buf = Buffer.alloc(22)
    const now = Date.now()
    // FILETIME: 100-nanosecond intervals since 1601-01-01
    const filetime = BigInt(now + 11644473600000) * 10000n
    buf.writeBigUInt64BE(filetime >> 16n, 0)
    randomBytes(16).copy(buf, 6)
    return buf.toString('base64')
  }
  const parent = Buffer.from(parentThreadIndex, 'base64')
  // The parent comes from somebody's email. One that is not a thread index would only break the headers of the answer
  if (!/^[A-Za-z0-9+/=]{28,700}$/.test(parentThreadIndex) || parent.length < 22 || (parent.length - 22) % 5 !== 0) return generateThreadIndex()
  const child = Buffer.alloc(parent.length + 5)
  parent.copy(child)
  const now = Date.now()
  const filetime = BigInt(now + 11644473600000) * 10000n
  const timeBytes = Buffer.alloc(8)
  timeBytes.writeBigUInt64BE(filetime)
  // 5-byte child block: top 4 bytes of FILETIME delta + 1 random byte
  timeBytes.copy(child, parent.length, 0, 4)
  child[parent.length + 4] = randomBytes(1)[0]
  return child.toString('base64')
}

export function stripSubjectPrefix(subject: string): string {
  // International Re:/Fwd: variants
  return subject.replace(
    /^(Re|Fwd|Fw|AW|WG|SV|VS|REF|TR|R|RIF|I|Odp|PD|RES|ENC|回复|转发|返信|転送)\s*:\s*/gi,
    '',
  ).trim()
}

export async function resolveThread(
  db: DB,
  organizationId: string,
  inboxId: string,
  opts: {
    inReplyTo?: string
    references?: string[]
    subject?: string
    from: string
    to: string[]
    /** 'outbound' when the inbox is the sender. Defaults to 'inbound' */
    direction?: 'inbound' | 'outbound'
  },
): Promise<{ threadId: string; isNew: boolean }> {
  // Strategy 1: Match by In-Reply-To or References against known message IDs
  const candidateIds: string[] = []
  if (opts.inReplyTo) candidateIds.push(opts.inReplyTo)
  if (opts.references) candidateIds.push(...opts.references)

  if (candidateIds.length > 0) {
    // An answer to a message of ours names the id that SES gave it
    const sesIds = [...candidateIds, ...candidateIds.map(sesIdOf).filter((id): id is string => id !== null)]
    // Two questions, each of which an index answers. Asked as one, SQLite would read the whole mailbox
    for (const known of [inArray(inboxMessages.messageId, candidateIds), inArray(inboxMessages.sesMessageId, sesIds)]) {
      const [match] = await db
        .select({ threadId: inboxMessages.threadId })
        .from(inboxMessages)
        .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), isNotNull(inboxMessages.threadId), known))
        .limit(1)
      if (match?.threadId) return { threadId: match.threadId, isNew: false }
    }
  }

  // Strategy 2: Subject-based fallback (stripped of Re:/Fwd:). A subject alone is not enough: two people can write
  // "Help", and merging them would show one person's conversation to the other. The outside party (the sender of
  // an inbound message, the recipients of an outbound one) must already be part of the thread.
  if (opts.subject) {
    const normalized = stripSubjectPrefix(opts.subject)
    const outsideParties = (opts.direction === 'outbound' ? opts.to : [opts.from]).map((email) =>
      email.toLowerCase(),
    )
    if (normalized.length > 0 && outsideParties.length > 0) {
      const takesPart = sql`exists (select 1 from json_each(${threads.participants}) where ${inArray(sql`lower(json_extract(value, '$.email'))`, outsideParties)})`
      const [same] = await db
        .select({ id: threads.id })
        .from(threads)
        .where(inOrganization(threads, organizationId, eq(threads.inboxId, inboxId), eq(threads.subjectKey, normalized), takesPart))
        .orderBy(sql`rowid`)
        .limit(1)
      if (same) return { threadId: same.id, isNew: false }
    }
  }

  // No match  - create new thread
  const threadId = generateId('thread')
  const participants = [
    { email: opts.from },
    ...opts.to.map((email) => ({ email })),
  ]

  await db.insert(threads).values({
    organizationId: organizationId,
    id: threadId,
    inboxId,
    subject: opts.subject ?? null,
    subjectKey: opts.subject ? stripSubjectPrefix(opts.subject) : null,
    participants,
    messageCount: 0,
  })

  return { threadId, isNew: true }
}

export async function incrementThreadCount(
  db: DB,
  organizationId: string,
  threadId: string,
  participantEmail?: string,
) {
  const [thread] = await db.select().from(threads).where(inOrganization(threads, organizationId, eq(threads.id, threadId))).limit(1)
  if (!thread) return

  const participants = thread.participants ?? []
  if (participantEmail && !participants.some((p) => p.email === participantEmail)) {
    participants.push({ email: participantEmail })
  }

  await db
    .update(threads)
    .set({
      messageCount: thread.messageCount + 1,
      lastMessageAt: new Date().toISOString(),
      participants,
    })
    .where(inOrganization(threads, organizationId, eq(threads.id, threadId)))
}

/**
 * Notes the subject without its prefixes for conversations from before that was stored. Runs at every start, and finds
 * nothing after the first one.
 */
export async function noteSubjects(db: DB): Promise<void> {
  for (;;) {
    const rows = await db
      .select({ id: threads.id, organizationId: threads.organizationId, subject: threads.subject, updatedAt: threads.updatedAt })
      .from(threads)
      // cross-organization: startup upgrade over every organization
      .where(sql`${threads.subjectKey} is null and ${threads.subject} is not null`)
      .limit(500)
    if (rows.length === 0) return
    // the conversation itself did not change, so it keeps its time of last update
    const noted = rows.map((row) =>
      db.update(threads).set({ subjectKey: stripSubjectPrefix(row.subject!), updatedAt: row.updatedAt }).where(inOrganization(threads, row.organizationId, eq(threads.id, row.id))),
    )
    // Together, because every write on its own waits for the disk
    await db.batch([noted[0], ...noted.slice(1)])
    if (rows.length < 500) return
  }
}
