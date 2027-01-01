import { createHash } from 'node:crypto'
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { domains, organizations, sendingCounters, suppressions } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { domainAndParents, domainOf } from './domain-policy.js'
import { fireWebhooks } from './webhook-service.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { AppError, ConflictError, ForbiddenError, NotFoundError, UnprocessableError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import { oneAtATime } from '../utils/one-at-a-time.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

// Every organization on a server sends through one SES account. AWS reviews that account when 5% of its mail bounces or
// 0.1% is reported as spam, and pauses it at 10% or 0.5%, for everyone. So addresses that bounced or complained are
// not written to again, an organization whose own rates reach the review levels is paused by itself, and the
// operator can cap how many people outside its domains an organization writes to in a day.

export type Suppression = InferSelectModel<typeof suppressions>
type Organization = InferSelectModel<typeof organizations>
export type PauseReason = NonNullable<Organization['sendingPausedReason']>

export const PROTECTION = {
  /** Days the rates are counted over */
  days: 7,
  /** Rates say nothing before this many recipients outside the organization's own domains */
  minimum: 100,
  bounce: { warn: 0.025, pause: 0.05 },
  complaint: { warn: 0.0005, pause: 0.001 },
}

/** What a new organization on a server with several of them may send to outside recipients in a day, until the operator says otherwise */
export const DEFAULT_DAILY_RECIPIENTS = 200

const HOUR = 60 * 60 * 1000
const day = (time = Date.now()) => new Date(time).toISOString().slice(0, 10)
const clean = (address: string) => address.trim().toLowerCase()

async function organization(db: DB, id: string): Promise<Organization> {
  const [found] = await db.select().from(organizations).where(eq(organizations.id, id)).limit(1)
  if (!found) throw new NotFoundError('Organization', id)
  return found
}

// ---------------------------------------------------------------------------
// The suppression list
// ---------------------------------------------------------------------------

/**
 * How the address of a person who asked to be forgotten stays on the list: as a hash, which still says "do not write
 * here" when the address is asked about, without the list holding the address.
 */
export const hashedAddress = (organizationId: string, address: string) =>
  `sha256:${createHash('sha256').update(`${organizationId}:${clean(address)}`).digest('hex')}`

/** Which of these addresses the organization does not write to any more. */
export async function suppressedAmong(db: DB, organizationId: string, addresses: string[]): Promise<Suppression[]> {
  const wanted = [...new Set(addresses.map(clean))]
  if (wanted.length === 0) return []
  const byHash = new Map(wanted.map((address) => [hashedAddress(organizationId, address), address]))
  const found = await db.select().from(suppressions).where(inOrganization(suppressions, organizationId, inArray(suppressions.address, [...wanted, ...byHash.keys()])))
  // The caller asked about the address, so naming it in the answer tells them nothing new
  return found.map((entry) => ({ ...entry, address: byHash.get(entry.address) ?? entry.address }))
}

/** Adds addresses to the list. One that is on it keeps its first reason. Returns the entries that are new. */
export async function suppress(
  db: DB,
  organizationId: string,
  addresses: string[],
  reason: Suppression['reason'],
  detail: string | null,
  actor: string,
): Promise<Suppression[]> {
  const added: Suppression[] = []
  for (const address of new Set(addresses.map(clean))) {
    if (!address.includes('@')) continue
    if ((await suppressedAmong(db, organizationId, [address])).length > 0) continue
    const [row] = await db
      .insert(suppressions)
      .values({ id: generateId('suppression'), organizationId, address, reason, detail: detail?.slice(0, 500) ?? null })
      .onConflictDoNothing()
      .returning()
    if (!row) continue
    added.push(row)
    await audit(db, organizationId, { actor, action: 'suppression.added', target: address, detail: { reason } })
    await fireWebhooks(db, organizationId, 'suppression.created', { suppression_id: row.id, address, reason })
  }
  return added
}

export async function addSuppression(db: DB, organizationId: string, input: { address: string; note?: string }, actor: string) {
  const address = clean(input.address)
  const [added] = await suppress(db, organizationId, [address], 'manual', input.note ?? null, actor)
  if (added) return added
  const [existing] = await suppressedAmong(db, organizationId, [address])
  throw new ConflictError(`'${address}' is already on the suppression list, for the reason '${existing?.reason}'`, 'already_suppressed')
}

/** By id or by address. Someone who was erased is on the list as a hash, and is found by their address all the same. */
async function findSuppression(db: DB, organizationId: string, idOrAddress: string): Promise<Suppression> {
  if (!idOrAddress.startsWith('sup_')) {
    const [found] = await suppressedAmong(db, organizationId, [idOrAddress])
    if (!found) throw new NotFoundError('Suppression', idOrAddress)
    return found
  }
  const [found] = await db.select().from(suppressions).where(inOrganization(suppressions, organizationId, eq(suppressions.id, idOrAddress))).limit(1)
  if (!found) throw new NotFoundError('Suppression', idOrAddress)
  return found
}

export const getSuppression = findSuppression

export async function removeSuppression(db: DB, organizationId: string, idOrAddress: string, actor: string) {
  const found = await findSuppression(db, organizationId, idOrAddress)
  const [stored] = await db.delete(suppressions).where(inOrganization(suppressions, organizationId, eq(suppressions.id, found.id))).returning({ address: suppressions.address })
  // An erased address is not written into the log again
  const target = stored?.address.startsWith('sha256:') ? stored.address.slice(0, 23) : found.address
  await audit(db, organizationId, { actor, action: 'suppression.removed', target, detail: { reason: found.reason } })
  return { id: found.id, deleted: true }
}

export async function listSuppressions(
  db: DB,
  organizationId: string,
  opts: { limit?: unknown; cursor?: string; reason?: string } = {},
) {
  const limit = pageSize(opts.limit)
  if (opts.reason && !['bounce', 'complaint', 'manual'].includes(opts.reason)) throw new ValidationError(`Invalid reason: ${opts.reason}`)
  const rows = await db
    .select()
    .from(suppressions)
    .where(
      inOrganization(
        suppressions,
        organizationId,
        opts.reason ? eq(suppressions.reason, opts.reason as Suppression['reason']) : undefined,
        afterCursor(suppressions, opts.cursor),
      ),
    )
    .orderBy(desc(suppressions.createdAt), desc(suppressions.id))
    .limit(limit + 1)
  const data = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data, has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

// ---------------------------------------------------------------------------
// Counting, and what follows from the counts
// ---------------------------------------------------------------------------

type Count = 'recipients' | 'outside' | 'bounces' | 'complaints'

async function add(db: DB, org: Pick<Organization, 'id' | 'sendingPeriod'>, counts: Partial<Record<Count, number>>): Promise<void> {
  const values = { recipients: 0, outside: 0, bounces: 0, complaints: 0, ...counts }
  await db
    .insert(sendingCounters)
    .values({ organizationId: org.id, day: day(), period: org.sendingPeriod, ...values })
    .onConflictDoUpdate({
      target: [sendingCounters.organizationId, sendingCounters.day, sendingCounters.period],
      set: {
        recipients: sql`${sendingCounters.recipients} + ${values.recipients}`,
        outside: sql`${sendingCounters.outside} + ${values.outside}`,
        bounces: sql`${sendingCounters.bounces} + ${values.bounces}`,
        complaints: sql`${sendingCounters.complaints} + ${values.complaints}`,
      },
    })
}

async function counted(db: DB, organizationId: string, since: string, period?: number) {
  const [sums] = await db
    .select({
      recipients: sql<number>`coalesce(sum(${sendingCounters.recipients}), 0)`,
      outside: sql<number>`coalesce(sum(${sendingCounters.outside}), 0)`,
      bounces: sql<number>`coalesce(sum(${sendingCounters.bounces}), 0)`,
      complaints: sql<number>`coalesce(sum(${sendingCounters.complaints}), 0)`,
    })
    .from(sendingCounters)
    .where(
      inOrganization(
        sendingCounters,
        organizationId,
        gte(sendingCounters.day, since),
        period === undefined ? undefined : eq(sendingCounters.period, period),
      ),
    )
  return { recipients: Number(sums.recipients), outside: Number(sums.outside), bounces: Number(sums.bounces), complaints: Number(sums.complaints) }
}

/**
 * Which of these addresses are not on a domain of the organization. Only a verified domain is its own: anyone can
 * add the name of a large mail provider, and would then write to its millions of addresses without a limit.
 */
async function outsideOf(db: DB, organizationId: string, addresses: string[]): Promise<string[]> {
  const verified = await db.select({ domain: domains.domain }).from(domains).where(inOrganization(domains, organizationId, eq(domains.verificationStatus, 'verified')))
  const own = new Set(verified.map((row) => row.domain))
  return addresses.filter((address) => !domainAndParents(domainOf(address)).some((domain) => own.has(domain)))
}

const refusals = {
  paused: (org: Organization) =>
    new ForbiddenError(
      org.sendingPausedReason === 'operator'
        ? 'Sending is paused for this organization. Its operator can resume it'
        : `Sending is paused for this organization, because too much of its mail ${org.sendingPausedReason === 'complaint_rate' ? 'was reported as spam' : 'bounced'}. Its operator can resume it`,
      'sending_paused',
    ),
  suppressed: (found: Suppression[]) =>
    new UnprocessableError(
      `${found.map(({ address }) => address).join(', ')} ${found.length === 1 ? 'is' : 'are'} on the suppression list (${[...new Set(found.map(({ reason }) => reason))].join(', ')}), so nothing is sent there`,
      'recipient_suppressed',
    ),
}

export interface Admission {
  /** Leave these out and send to the rest. Without it, one suppressed address refuses the whole message */
  skipSuppressed?: boolean
  /** Count the recipients against the day. Off for a check that comes before the real one */
  count?: boolean
}

/**
 * Whether an organization may send email to these recipients now. Throws when it may not, and returns the recipients
 * that may be written to. Every way of sending email asks here: single emails, mail from a mailbox, campaigns and
 * sequences.
 */
export function admit(db: DB, organizationId: string, recipients: string[], opts: Admission = {}): Promise<string[]> {
  // One at a time for an organization: the limit is read and then raised, and requests that arrive together would
  // all find room
  return oneAtATime(`sending:${organizationId}`, async () => {
    const org = await organization(db, organizationId)
    if (org.sendingStatus === 'paused') throw refusals.paused(org)

    const all = [...new Set(recipients.map(clean))]
    const suppressed = await suppressedAmong(db, organizationId, all)
    if (suppressed.length > 0 && !opts.skipSuppressed) throw refusals.suppressed(suppressed)
    const blocked = new Set(suppressed.map(({ address }) => address))
    const allowed = all.filter((address) => !blocked.has(address))
    if (allowed.length === 0 && all.length > 0) throw refusals.suppressed(suppressed)
    if (!opts.count) return allowed

    const outside = await outsideOf(db, organizationId, allowed)
    if (org.dailyRecipientLimit !== null && outside.length > 0) {
      const today = await counted(db, organizationId, day())
      if (today.outside + outside.length > org.dailyRecipientLimit) {
        throw new AppError(
          'rate_limit_error',
          `This organization may write to ${org.dailyRecipientLimit} recipients outside its own domains in a day, and has written to ${today.outside} today. Its operator can raise the limit`,
          'daily_limit',
          429,
        )
      }
    }
    await add(db, org, { recipients: allowed.length, outside: outside.length })
    return allowed
  })
}

/** True for a refusal that will not go away by trying again soon: the organization is paused or over its day. */
export const isSendingStop = (err: unknown) => err instanceof AppError && (err.code === 'sending_paused' || err.code === 'daily_limit')

const rate = (part: number, whole: number) => (whole > 0 ? Math.min(1, part / whole) : 0)

/**
 * The numbers behind the pause, for the current period of the organization. The rates are shares of the recipients
 * outside its own domains: mail to itself costs an organization nothing, and counting it would let it water down
 * its bounces.
 */
async function record(db: DB, org: Organization) {
  const since = day(Date.now() - (PROTECTION.days - 1) * 24 * HOUR)
  const sums = await counted(db, org.id, since, org.sendingPeriod)
  return { ...sums, bounceRate: rate(sums.bounces, sums.outside), complaintRate: rate(sums.complaints, sums.outside) }
}

/**
 * Notes that mail bounced for good or was reported as spam: the addresses go on the suppression list, and the
 * organization is warned or paused when too much of its mail ends this way.
 */
export async function recordFeedback(
  db: DB,
  config: Pick<Config, 'sendingProtection'>,
  organizationId: string,
  kind: 'bounce' | 'complaint',
  addresses: string[],
  detail: string | null,
  /** False for a report about mail this server did not send: the address is still given up, and nothing is counted */
  ours = true,
): Promise<void> {
  if (addresses.length === 0) return
  await suppress(db, organizationId, addresses, kind, detail, 'system')
  if (!ours) return
  const org = await organization(db, organizationId)
  await add(db, org, kind === 'bounce' ? { bounces: addresses.length } : { complaints: addresses.length })
  if (config.sendingProtection === false || org.sendingStatus === 'paused') return

  const now = await record(db, org)
  if (now.outside < PROTECTION.minimum) return
  const numbers = { recipients: now.outside, bounce_rate: now.bounceRate, complaint_rate: now.complaintRate }
  const reason: PauseReason | null =
    now.complaintRate >= PROTECTION.complaint.pause ? 'complaint_rate' : now.bounceRate >= PROTECTION.bounce.pause ? 'bounce_rate' : null
  if (reason) {
    await pauseSending(db, organizationId, reason, 'system', numbers)
    return
  }
  const worrying = now.complaintRate >= PROTECTION.complaint.warn || now.bounceRate >= PROTECTION.bounce.warn
  const warnedLately = org.sendingWarnedAt !== null && Date.now() - new Date(org.sendingWarnedAt).getTime() < 24 * HOUR
  if (!worrying || warnedLately) return
  await db.update(organizations).set({ sendingWarnedAt: new Date().toISOString() }).where(eq(organizations.id, organizationId))
  await audit(db, organizationId, { actor: 'system', action: 'sending.warning', detail: numbers })
  await fireWebhooks(db, organizationId, 'sending.warning', numbers)
}

export async function pauseSending(db: DB, organizationId: string, reason: PauseReason, actor: string, numbers: Record<string, number> = {}) {
  const paused = await db
    .update(organizations)
    .set({ sendingStatus: 'paused', sendingPausedReason: reason, sendingPausedAt: new Date().toISOString() })
    .where(and(eq(organizations.id, organizationId), eq(organizations.sendingStatus, 'active')))
    .returning({ id: organizations.id })
  if (paused.length > 0) {
    await audit(db, organizationId, { actor, action: 'sending.paused', detail: { reason, ...numbers } })
    await fireWebhooks(db, organizationId, 'sending.paused', { reason, ...numbers })
  }
  return sendingOf(db, organizationId)
}

/** Lets the organization send again. Its bounces and complaints are counted afresh, or the next one would pause it again. */
export async function resumeSending(db: DB, organizationId: string, actor: string) {
  const resumed = await db
    .update(organizations)
    .set({ sendingStatus: 'active', sendingPausedReason: null, sendingPausedAt: null, sendingWarnedAt: null, sendingPeriod: sql`${organizations.sendingPeriod} + 1` })
    .where(and(eq(organizations.id, organizationId), eq(organizations.sendingStatus, 'paused')))
    .returning({ id: organizations.id })
  if (resumed.length > 0) {
    await audit(db, organizationId, { actor, action: 'sending.resumed' })
    await fireWebhooks(db, organizationId, 'sending.resumed', {})
  }
  return sendingOf(db, organizationId)
}

/** How sending stands for an organization: whether it is paused, its limit, and what the last days looked like. */
export async function sendingOf(db: DB, organizationId: string) {
  const org = await organization(db, organizationId)
  const today = await counted(db, organizationId, day())
  const { outside, ...counts } = await record(db, org)
  const lastDays = { recipients: counts.recipients, outsideRecipients: outside, bounces: counts.bounces, complaints: counts.complaints, bounceRate: counts.bounceRate, complaintRate: counts.complaintRate }
  return {
    status: org.sendingStatus,
    pausedReason: org.sendingPausedReason,
    pausedAt: org.sendingPausedAt,
    dailyRecipientLimit: org.dailyRecipientLimit,
    today: { recipients: today.recipients, outsideRecipients: today.outside },
    lastDays: { days: PROTECTION.days, ...lastDays },
    thresholds: { minimumRecipients: PROTECTION.minimum, bounceRate: PROTECTION.bounce, complaintRate: PROTECTION.complaint },
  }
}
