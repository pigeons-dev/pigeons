import { desc, eq, gte, inArray, isNull, lt, or, sql, type Column, type InferSelectModel, type SQL } from 'drizzle-orm'
import {
  contactRules,
  domains,
  inboxMessages,
  type AgentLimits,
  type agents,
  type MessageAuthentication,
} from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { domainAndParents, domainOf } from './domain-policy.js'
import { outboundFinding, type OutboundFinding } from './outbound-checks.js'
import type { DB } from '../db/index.js'

type Agent = InferSelectModel<typeof agents>
type Rule = InferSelectModel<typeof contactRules>
type Direction = 'inbound' | 'outbound'
export type Trust = 'allowed' | 'known' | 'stranger' | 'unverified'

export const DEFAULT_LIMITS: Required<AgentLimits> = {
  perRecipientPerHour: 20,
  newRecipientsPerDay: 50,
  turnsPerThreadPerHour: 20,
  messagesPerTask: 40,
  tasksPerAgentPerHour: 30,
  tasksPerHour: 100,
  messagesPerHour: 50,
  messagesPerDay: 200,
}

/**
 * The rule that decides about an address, or null when none matches. A block for the whole organization always
 * wins. Otherwise the agent's own rules come before the organization's, an address before a domain, a longer
 * domain before a shorter one, and a block before an allow.
 */
export function decidingRule(rules: Rule[], address: string, direction: Direction): Rule | null {
  const domains = domainAndParents(domainOf(address))
  const matching = rules.filter(
    (rule) =>
      (rule.direction === 'both' || rule.direction === direction) &&
      (rule.matchType === 'address' ? rule.match === address.toLowerCase() : domains.includes(rule.match)),
  )
  const rank = (rule: Rule) => [
    rule.agentId === null && rule.action === 'block' ? 1 : 0,
    rule.agentId === null ? 0 : 1,
    rule.matchType === 'address' ? 1 : 0,
    rule.match.length,
    rule.action === 'block' ? 1 : 0,
  ]
  matching.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    const i = x.findIndex((value, index) => value !== y[index])
    return i === -1 ? 0 : y[i] - x[i]
  })
  return matching[0] ?? null
}

/** Every rule that could apply to these addresses, for one agent. */
export async function rulesFor(db: DB, organizationId: string, agentId: string, addresses: string[]): Promise<Rule[]> {
  const matches = new Set(addresses.flatMap((address) => [address.toLowerCase(), ...domainAndParents(domainOf(address))]))
  if (matches.size === 0) return []
  return db
    .select()
    .from(contactRules)
    .where(
      inOrganization(
        contactRules,
        organizationId,
        or(isNull(contactRules.agentId), eq(contactRules.agentId, agentId)),
        inArray(contactRules.match, [...matches]),
      ),
    )
}

/**
 * Whether one agent may give work to another. Agents of an organization may, unless a rule blocks it on either
 * side, or an agent only talks to contacts that a rule allows.
 */
export async function agentsMayTalk(db: DB, from: Agent, others: Agent[]): Promise<Set<string>> {
  const rules = await db
    .select()
    .from(contactRules)
    .where(inOrganization(contactRules, from.organizationId, eq(contactRules.matchType, 'agent')))
  const verdict = (owner: Agent, contact: Agent, direction: Direction, policy: string) => {
    const matching = rules.filter(
      (rule) =>
        rule.match === contact.id &&
        (rule.agentId === null || rule.agentId === owner.id) &&
        (rule.direction === 'both' || rule.direction === direction),
    )
    // The same order as for email: a block for everyone, then the agent's own rule, then the organization's
    const rule =
      matching.find((rule) => !rule.agentId && rule.action === 'block') ??
      matching.find((rule) => rule.agentId && rule.action === 'block') ??
      matching.find((rule) => rule.agentId) ??
      matching[0]
    return rule ? rule.action === 'allow' : policy !== 'rules_only'
  }
  return new Set(
    others
      .filter((to) => to.id !== from.id)
      .filter((to) => verdict(from, to, 'outbound', from.outboundPolicy) && verdict(to, from, 'inbound', to.inboundPolicy))
      .map((to) => to.id),
  )
}

type Verification = 'passed' | 'failed' | 'unknown'

/**
 * Whether SES could confirm the From address. A domain without DMARC is confirmed when the server that sent the mail
 * may send for exactly that domain (SPF), which is one of the two things DMARC would have checked. Otherwise it can
 * be neither confirmed nor ruled out.
 */
export function verification(authentication: MessageAuthentication | null | undefined): Verification {
  if (authentication?.dmarc === 'PASS') return 'passed'
  if (authentication?.dmarc === 'FAIL') return 'failed'
  return authentication?.spfAligned === true && authentication.spf === 'PASS' ? 'passed' : 'unknown'
}

const addressesOf = (row: { to: string[]; cc: string[] | null }) =>
  [...row.to, ...(row.cc ?? [])].map((address) => address.toLowerCase())

/** Messages of a mailbox that name one of these addresses. Only those are read, however large the mailbox is. */
function mentioning(addresses: string[]): SQL {
  const listed = (column: Column) =>
    sql`exists (select 1 from json_each(${column}) where ${inArray(sql`lower(value)`, addresses)})`
  return or(
    inArray(sql`lower(${inboxMessages.from})`, addresses),
    listed(inboxMessages.to),
    sql`(${inboxMessages.cc} is not null and ${listed(inboxMessages.cc)})`,
  )!
}

/**
 * Which of these addresses the agent already talks to: anyone it has sent a message to, and anyone who wrote to
 * it themselves. People a stranger only copied in do not count, or a stranger could use the agent to reach them.
 * Neither does a sender whose address was not confirmed: anyone can write an address in From, and the agent's
 * answer would then go to a person who never wrote.
 */
export async function knownAmong(
  db: DB,
  organizationId: string,
  inboxId: string,
  addresses: string[],
  before?: string,
): Promise<{ writtenTo: Set<string>; wroteFirst: Set<string> }> {
  const writtenTo = new Set<string>()
  const wroteFirst = new Set<string>()
  if (addresses.length === 0) return { writtenTo, wroteFirst }

  const rows = await db
    .select({
      direction: inboxMessages.direction,
      from: inboxMessages.from,
      to: inboxMessages.to,
      cc: inboxMessages.cc,
      trust: inboxMessages.trust,
      authentication: inboxMessages.authentication,
    })
    .from(inboxMessages)
    .where(
      inOrganization(
        inboxMessages,
        organizationId,
        eq(inboxMessages.inboxId, inboxId),
        eq(inboxMessages.blocked, false),
        mentioning(addresses),
        before ? lt(inboxMessages.createdAt, before) : undefined,
      ),
    )

  for (const row of rows) {
    if (row.direction === 'outbound') {
      addressesOf(row).forEach((address) => writtenTo.add(address))
    } else if (verification(row.authentication) === 'passed') {
      wroteFirst.add(row.from.toLowerCase())
      if (row.trust === 'allowed' || row.trust === 'known') addressesOf(row).forEach((address) => wroteFirst.add(address))
    }
  }
  return { writtenTo, wroteFirst }
}

/** What an inbound message is worth, and whether the agent gets to see it. */
export async function judgeInbound(
  db: DB,
  agent: Agent,
  inboxId: string,
  message: { from: string; authentication: MessageAuthentication },
): Promise<{ trust: Trust; blocked: boolean }> {
  const { organizationId } = agent
  const rule = decidingRule(await rulesFor(db, organizationId, agent.id, [message.from]), message.from, 'inbound')
  const verified = verification(message.authentication) === 'passed'

  let trust: Trust = verified ? 'stranger' : 'unverified'
  if (verified && rule?.action === 'allow') {
    trust = 'allowed'
  } else if (verified) {
    const { writtenTo } = await knownAmong(db, organizationId, inboxId, [message.from.toLowerCase()])
    if (writtenTo.has(message.from.toLowerCase())) trust = 'known'
  }

  if (rule?.action === 'block') return { trust, blocked: true }
  // An allow rule only counts for a sender that was confirmed, or anyone could write that address in From
  if (agent.inboundPolicy === 'rules_only') return { trust, blocked: trust !== 'allowed' }
  // Mail whose sender nobody could confirm is the operator's to look at, not the agent's
  return { trust, blocked: agent.inboundPolicy === 'verified_only' && trust === 'unverified' }
}

/**
 * The domains an agent knows: those of its organization, those its rules allow, and those it wrote to lately. A
 * sender on a domain that looks like one of them, without being it, is worth a warning.
 */
export async function knownDomains(db: DB, agent: Agent, inboxId: string): Promise<string[]> {
  const { organizationId } = agent
  const own = await db.select({ domain: domains.domain }).from(domains).where(inOrganization(domains, organizationId))
  const allowed = await db
    .select({ match: contactRules.match })
    .from(contactRules)
    .where(
      inOrganization(
        contactRules,
        organizationId,
        eq(contactRules.action, 'allow'),
        inArray(contactRules.matchType, ['address', 'domain']),
        or(isNull(contactRules.agentId), eq(contactRules.agentId, agent.id)),
      ),
    )
  const written = await db
    .select({ to: inboxMessages.to })
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.inboxId, inboxId), eq(inboxMessages.direction, 'outbound')))
    .orderBy(desc(inboxMessages.createdAt))
    .limit(200)
  return [...new Set([...own.map((row) => row.domain), ...allowed.map((row) => domainOf(row.match)), ...written.flatMap((row) => row.to.map(domainOf))])]
}

export type OutboundVerdict =
  | { kind: 'send' }
  | { kind: 'refuse'; code: string; message: string; status: 403 | 409 | 429 }
  | { kind: 'hold'; why: 'new_recipient' | 'sender_check_failed' | 'sender_not_confirmed' | 'outside_workspace' | OutboundFinding; recipients: string[] }

const HOUR = 60 * 60 * 1000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

/**
 * Whether a message may go out. Blocks count for everyone. The policy, approvals and limits hold back an agent
 * using its own key, and not an admin key, which acts for the operator.
 */
export async function judgeOutbound(
  db: DB,
  agent: Agent,
  inboxId: string,
  message: { recipients: string[]; threadId?: string | null; subject?: string; text?: string; html?: string; files?: string },
  asAgent: boolean,
): Promise<OutboundVerdict> {
  const { organizationId } = agent
  const recipients = [...new Set(message.recipients.map((address) => address.toLowerCase()))]
  const rules = await rulesFor(db, organizationId, agent.id, recipients)
  const allowed = new Set<string>()
  for (const address of recipients) {
    const rule = decidingRule(rules, address, 'outbound')
    if (rule?.action === 'block') {
      return { kind: 'refuse', status: 403, code: 'recipient_blocked', message: `A contact rule blocks writing to ${address}` }
    }
    if (rule?.action === 'allow') allowed.add(address)
  }
  if (!asAgent) return { kind: 'send' }

  const unlisted = recipients.filter((address) => !allowed.has(address))
  if (agent.outboundPolicy === 'rules_only' && unlisted.length > 0) {
    return {
      kind: 'refuse',
      status: 403,
      code: 'recipient_not_allowed',
      message: `This agent may only write to allowed contacts, and ${unlisted.join(', ')} is not one`,
    }
  }

  const { writtenTo, wroteFirst } = await knownAmong(db, organizationId, inboxId, recipients)
  const limited = await overLimit(db, agent, inboxId, recipients, writtenTo, message)
  if (limited) return limited

  // Whoever it goes to, and whatever the policy: a credential or a link full of data leaves only when a person agrees
  const finding = outboundFinding(message.files ? { ...message, text: `${message.text ?? ''}\n${message.files}` } : message)
  if (finding) return { kind: 'hold', why: finding, recipients }

  if (agent.outboundPolicy === 'approve_new') {
    const unknown = unlisted.filter((address) => !writtenTo.has(address) && !wroteFirst.has(address))
    if (unknown.length > 0) {
      const doubt = await doubtfulSenders(db, organizationId, inboxId, unknown)
      return { kind: 'hold', why: doubt ?? 'new_recipient', recipients: unknown }
    }
  }
  return { kind: 'send' }
}

/** Whether any of these addresses wrote, but in mail whose sender check failed or could not be made. */
async function doubtfulSenders(db: DB, organizationId: string, inboxId: string, addresses: string[]): Promise<'sender_check_failed' | 'sender_not_confirmed' | null> {
  const rows = await db
    .select({ authentication: inboxMessages.authentication })
    .from(inboxMessages)
    .where(
      inOrganization(
        inboxMessages,
        organizationId,
        eq(inboxMessages.inboxId, inboxId),
        eq(inboxMessages.direction, 'inbound'),
        eq(inboxMessages.blocked, false),
        inArray(sql`lower(${inboxMessages.from})`, addresses),
      ),
    )
  if (rows.some((row) => verification(row.authentication) === 'failed')) return 'sender_check_failed'
  return rows.length > 0 ? 'sender_not_confirmed' : null
}

async function overLimit(
  db: DB,
  agent: Agent,
  inboxId: string,
  recipients: string[],
  writtenTo: Set<string>,
  message: { threadId?: string | null; subject?: string; text?: string; html?: string },
): Promise<OutboundVerdict | null> {
  const limits = { ...DEFAULT_LIMITS, ...agent.limits }
  const sent = await db
    .select()
    .from(inboxMessages)
    .where(
      inOrganization(
        inboxMessages,
        agent.organizationId,
        eq(inboxMessages.inboxId, inboxId),
        eq(inboxMessages.direction, 'outbound'),
        gte(inboxMessages.createdAt, ago(24 * HOUR)),
      ),
    )
  const refuse = (status: 409 | 429, code: string, text: string): OutboundVerdict => ({ kind: 'refuse', status, code, message: text })

  // Everything together, whoever it goes to: an agent that was talked into writing to many people stops here
  if (sent.length >= limits.messagesPerDay) {
    return refuse(429, 'day_limit', `This agent has sent ${sent.length} messages in the last day, which is its limit`)
  }
  const lastHour = sent.filter((row) => row.createdAt >= ago(HOUR)).length
  if (lastHour >= limits.messagesPerHour) {
    return refuse(429, 'hour_limit', `This agent has sent ${lastHour} messages in the last hour, which is its limit`)
  }

  for (const address of recipients) {
    const theirs = sent.filter((row) => addressesOf(row).includes(address))
    const repeated = theirs.some(
      (row) =>
        row.createdAt >= ago(HOUR / 6) &&
        (row.subject ?? '') === (message.subject ?? '') &&
        (row.text ?? '') === (message.text ?? '') &&
        (row.html ?? '') === (message.html ?? ''),
    )
    if (repeated) return refuse(409, 'duplicate_message', `The same message was sent to ${address} in the last ten minutes`)
    if (theirs.filter((row) => row.createdAt >= ago(HOUR)).length >= limits.perRecipientPerHour) {
      return refuse(429, 'recipient_limit', `This agent has sent ${limits.perRecipientPerHour} messages to ${address} in the last hour`)
    }
  }

  const adding = recipients.filter((address) => !writtenTo.has(address)).length
  if (adding > 0) {
    // Everyone written to in the last day, less those the agent had already written to before that
    const today = [...new Set(sent.flatMap(addressesOf))]
    const earlier = await knownAmong(db, agent.organizationId, inboxId, today, ago(24 * HOUR))
    const newToday = today.filter((address) => !earlier.writtenTo.has(address)).length
    if (newToday + adding > limits.newRecipientsPerDay) {
      return refuse(429, 'new_recipient_limit', `This agent may write to ${limits.newRecipientsPerDay} new people a day`)
    }
  }

  if (message.threadId) {
    const turns = sent.filter((row) => row.threadId === message.threadId && row.createdAt >= ago(HOUR)).length
    if (turns >= limits.turnsPerThreadPerHour) {
      return refuse(429, 'turn_limit', `This agent has sent ${turns} messages in this thread in the last hour`)
    }
  }
  return null
}
