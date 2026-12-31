import type { WebClient } from '@slack/web-api'
import { and, desc, eq, gte, inArray, isNull, lt, or } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { agents, contactRules, jobs, slackMessages, type HeldMessage } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { audit } from '../audit.js'
import { noteClaim, type Claim } from '../claims.js'
import { DEFAULT_LIMITS } from '../policy.js'
import { fireWebhooks } from '../webhook-service.js'
import type { Hold } from '../inbox-sender.js'
import { outboundFinding } from '../outbound-checks.js'
import { afterCursor, encodeCursor, pageSize } from '../../utils/cursor.js'
import { isUniqueViolation } from '../../utils/db-errors.js'
import { AppError, ConflictError, ForbiddenError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors.js'
import { oneAtATime } from '../../utils/one-at-a-time.js'
import { generateId } from '../../utils/id.js'
import { connectedApp, findApp, markDisconnected, withApp, type SlackApp } from './apps.js'
import { slackError } from './client.js'
import { findChannel, findPerson, person, type Channel } from './directory.js'
import type { DB } from '../../db/index.js'

export type SlackMessage = InferSelectModel<typeof slackMessages>
type Agent = InferSelectModel<typeof agents>

const HOUR = 60 * 60 * 1000
/** A message that is still being sent after this long was cut off, such as by a restart */
const SENDING_MS = 2 * 60 * 1000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function present(message: SlackMessage) {
  const { blocked: _blocked, ts, threadTs, userId, userName, ...rest } = message
  const cutOff = message.status === 'sending' && message.updatedAt < ago(SENDING_MS)
  return {
    ...rest,
    status: cutOff ? ('unknown' as const) : message.status,
    slackTs: ts,
    thread: threadTs,
    from: message.direction === 'inbound' ? { id: userId, name: userName } : null,
  }
}

// ---------------------------------------------------------------------------
// Receiving
// ---------------------------------------------------------------------------

interface SlackEvent {
  type?: string
  subtype?: string
  bot_id?: string
  user?: string
  text?: string
  ts?: string
  thread_ts?: string
  channel?: string
  channel_type?: string
  files?: Array<{ name?: string }>
}

const TEXT_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast'])
const TYPES: Record<string, SlackMessage['channelType']> = { im: 'direct', mpim: 'group' }

/** What the person typed. Slack sends three characters encoded, which would spoil every piece of code. */
const decoded = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** Files are not passed on. The agent is told, or it would answer as if there had been none. */
function withFiles(event: SlackEvent): string {
  const names = (event.files ?? []).map((file) => (file.name ?? 'unnamed').replace(/\s+/g, ' ').slice(0, 100))
  return [decoded(event.text ?? ''), names.length > 0 ? `[Sent with files that you cannot open: ${names.join(', ')}]` : ''].filter(Boolean).join('\n\n')
}

/**
 * Takes an event from Slack. Only what is meant for the agent is stored: direct messages, mentions, and answers in
 * threads it is part of. It is stored out of the agent's sight until the sender was looked up, so when that fails
 * the agent never sees it.
 */
export async function receiveEvent(db: DB, app: SlackApp, event: SlackEvent): Promise<void> {
  const { organizationId, agentId } = app
  if (event.type === 'app_uninstalled' || event.type === 'tokens_revoked') {
    await markDisconnected(db, app, event.type)
    return
  }
  if (app.status !== 'connected' || (event.type !== 'message' && event.type !== 'app_mention')) return
  // Agents talk to each other through tasks. Two bots that answer each other here would never stop
  if (event.bot_id || !event.user || event.user === app.botUserId) return
  if (!TEXT_SUBTYPES.has(event.subtype) || !event.ts || !event.channel) return
  const text = withFiles(event)
  if (!text) return

  const direct = event.channel_type === 'im'
  const mentioned = event.type === 'app_mention' || (app.botUserId !== null && (event.text ?? '').includes(`<@${app.botUserId}>`))
  if (!direct && !mentioned) {
    if (!event.thread_ts) return
    const [known] = await db
      .select({ id: slackMessages.id })
      .from(slackMessages)
      .where(
        inOrganization(
          slackMessages, organizationId, eq(slackMessages.agentId, agentId), eq(slackMessages.channel, event.channel), eq(slackMessages.blocked, false),
          or(eq(slackMessages.ts, event.thread_ts), eq(slackMessages.threadTs, event.thread_ts)),
        ),
      )
      .limit(1)
    if (!known) return
  }

  const id = generateId('slackMessage')
  try {
    await db.batch([
      db.insert(slackMessages).values({
        id, organizationId, agentId, direction: 'inbound', channel: event.channel, channelType: TYPES[event.channel_type ?? ''] ?? 'channel',
        ts: event.ts, threadTs: event.thread_ts ?? null, userId: event.user, text, blocked: true, status: 'checking',
      }),
      db.insert(jobs).values({ id: generateId('job'), organizationId, type: 'slack.receive', payload: { organizationId, messageId: id } }),
    ])
  } catch (err) {
    // Slack sends an event again when it is unsure, and a mention arrives as two events
    if (!isUniqueViolation(err, 'slack_messages.ts')) throw err
  }
}

/** The rule that decides about a Slack person or channel, in the same order as for email. */
async function slackRule(db: DB, agent: Agent, ids: string[], direction: 'inbound' | 'outbound') {
  const rules = (
    await db
      .select()
      .from(contactRules)
      .where(
        inOrganization(
          contactRules, agent.organizationId, eq(contactRules.matchType, 'slack'), inArray(contactRules.match, ids),
          or(isNull(contactRules.agentId), eq(contactRules.agentId, agent.id)),
        ),
      )
  ).filter((rule) => rule.direction === 'both' || rule.direction === direction)
  return (
    rules.find((rule) => !rule.agentId && rule.action === 'block') ??
    rules.find((rule) => rule.agentId && rule.action === 'block') ??
    rules.find((rule) => rule.agentId) ??
    rules[0] ??
    null
  )
}

/** Looks up who wrote a stored message, and shows it to the agent if that person may write to it. */
export async function checkReceived(db: DB, organizationId: string, id: string): Promise<void> {
  const [message] = await db.select().from(slackMessages).where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id))).limit(1)
  if (message?.status !== 'checking') return
  const app = await findApp(db, organizationId, message.agentId)
  const [agent] = await db.select().from(agents).where(inOrganization(agents, organizationId, eq(agents.id, message.agentId))).limit(1)
  if (app?.status !== 'connected' || !agent) return

  const sender = await withApp(db, app, (client) => person(client, app, message.userId!))
  const rule = await slackRule(db, agent, [message.userId!, message.channel], 'inbound')
  const trust = rule?.action === 'allow' ? 'allowed' : sender.outside ? 'stranger' : 'member'
  const blocked = sender.bot || rule?.action === 'block' || trust === 'stranger' || (agent.inboundPolicy === 'rules_only' && trust !== 'allowed')
  const updated = await db
    .update(slackMessages)
    // The agent knows itself by its handle, and not by the id that Slack gave its app
    .set({ status: 'new', userName: sender.name, trust, blocked, text: message.text.replaceAll(`<@${app.botUserId}>`, `@${agent.handle}`) })
    .where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id), eq(slackMessages.status, 'checking')))
    .returning({ id: slackMessages.id })
  if (updated.length === 0) return
  if (blocked) {
    await audit(db, organizationId, { actor: 'system', action: 'message.blocked', agentId: agent.id, target: message.userId, detail: { message: id, trust, channel: 'slack' } })
    await fireWebhooks(db, organizationId, 'message.blocked', { agent_id: agent.id, message_id: id })
    return
  }
  await fireWebhooks(db, organizationId, 'slack.message.received', {
    agent_id: agent.id, message_id: id, channel: message.channel, thread: message.threadTs, trust,
  })
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Mail kept from the agent is for the operator, and what is still being checked is for nobody. */
const visible = (includeBlocked: boolean) => (includeBlocked ? undefined : eq(slackMessages.blocked, false))

async function find(db: DB, organizationId: string, agentId: string, id: string, includeBlocked = false): Promise<SlackMessage> {
  const [message] = await db
    .select()
    .from(slackMessages)
    .where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id), eq(slackMessages.agentId, agentId), visible(includeBlocked)))
    .limit(1)
  if (!message) throw new NotFoundError('Slack message', id)
  return message
}

export async function getSlackMessage(db: DB, organizationId: string, agentId: string, id: string, includeBlocked: boolean) {
  return present(await find(db, organizationId, agentId, id, includeBlocked))
}

export async function listSlackMessages(
  db: DB,
  organizationId: string,
  agentId: string,
  opts: {
    direction?: 'inbound' | 'outbound'
    status?: SlackMessage['status']
    channel?: string
    thread?: string
    blocked?: boolean
    limit?: number
    cursor?: string
    waitSeconds?: number
    closed?: () => boolean
  } = {},
) {
  const limit = pageSize(opts.limit)
  const until = Date.now() + Math.min(opts.waitSeconds ?? 0, 30) * 1000
  for (;;) {
    const rows = await db
      .select()
      .from(slackMessages)
      .where(
        inOrganization(
          slackMessages,
          organizationId,
          eq(slackMessages.agentId, agentId),
          eq(slackMessages.blocked, opts.blocked ?? false),
          opts.direction ? eq(slackMessages.direction, opts.direction) : undefined,
          opts.status ? eq(slackMessages.status, opts.status) : undefined,
          opts.channel ? eq(slackMessages.channel, opts.channel) : undefined,
          opts.thread ? or(eq(slackMessages.threadTs, opts.thread), eq(slackMessages.ts, opts.thread)) : undefined,
          afterCursor(slackMessages, opts.cursor),
        ),
      )
      .orderBy(desc(slackMessages.createdAt), desc(slackMessages.id))
      .limit(limit + 1)
    if (rows.length > 0 || Date.now() >= until || opts.closed?.()) {
      const page = rows.slice(0, limit)
      const hasMore = rows.length > limit
      return { data: page.map(present), has_more: hasMore, next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, until - Date.now())))
  }
}

/** Takes a new message, so that only one copy of the agent answers it. */
export async function takeSlackMessage(db: DB, organizationId: string, agentId: string, id: string, claim?: Claim) {
  const message = await find(db, organizationId, agentId, id)
  if (claim?.held) return present(message)
  const take = db
    .update(slackMessages)
    .set({ status: 'taken' })
    .where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id), eq(slackMessages.status, 'new')))
    .returning()
  const [[taken]] = await db.batch(claim ? [take, noteClaim(db, organizationId, claim)] : [take])
  if (!taken) throw new ConflictError('This message was already taken', 'message_taken')
  return present(taken)
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SlackSendInput {
  /** A channel or person, by id or name, or the id of a message to answer */
  to: string
  text: string
  thread?: string
  messageId?: string
}

export type SlackSendResult =
  | { held: false; message: ReturnType<typeof present> }
  | { held: true; hold: Hold; input: HeldMessage }

const REFUSALS: Record<string, string> = {
  not_in_channel: 'The app is not in this channel. Someone has to invite it with /invite',
  channel_not_found: 'Slack does not know this channel, or the app cannot see it',
  is_archived: 'This channel is archived',
  msg_too_long: 'The message is too long for Slack',
  ratelimited: 'Slack asks to slow down. Try again in a minute',
  restricted_action: 'A setting of this Slack workspace does not allow it',
  cannot_dm_bot: 'Bots cannot be written to. Use a task for another agent',
}
const refused = (error: string) => new UnprocessableError(REFUSALS[error] ?? `Slack refused the message: ${error}`, 'slack_refused')

/**
 * Turns off mentions of whole channels and groups, which an agent could be talked into using. For Markdown, Slack
 * keeps a second copy as text in which an escaped `&lt;!channel>` is a plain `<!channel>` again. An invisible character
 * breaks the word in both. HTML comments and doctypes, which are common in code, stay as they are.
 */
const calmText = (text: string) => text.replace(/<!/g, '&lt;!')
const calmMarkdown = (text: string) =>
  text.replace(/((?:<|&lt;|&#0*60;|&#x0*3c;)\\?(?:!|&excl;|&#0*33;|&#x0*21;))(?!--|doctype|\[cdata)/gi, '$1\u2060')

/** Slack takes this much as Markdown, and no more than 50 headings, tables and the like in one message */
const MAX_MARKDOWN = 12_000
const NOT_AS_MARKDOWN = ['invalid_blocks', 'msg_blocks_too_long', 'msg_too_long']

/** Slack leaves out the rows and columns of a table that go beyond this, and says nothing */
const MAX_TABLE = { rows: 100, columns: 20 }

function losesCells(text: string): boolean {
  const lines = text.split('\n').map((line) => line.replace(/^[\s>]+/, '').trimEnd())
  const cells = (line: string) => line.replace(/^\|/, '').replace(/\|$/, '').split('|')
  return lines.some((line, at) => {
    // The line of dashes below the head of a table
    if (at === 0 || !line.includes('|') || !cells(line).every((cell) => /^:?-+:?$/.test(cell.trim()))) return false
    const end = lines.indexOf('', at)
    const rows = (end < 0 ? lines.length : end) - at
    return rows > MAX_TABLE.rows || cells(line).length > MAX_TABLE.columns
  })
}

/** Posts what an agent wrote. Agents write Markdown. What Slack cannot show as that is posted as it is written. */
async function post(client: WebClient, text: string, to: { channel: string; thread_ts?: string }) {
  // Slack would open links to show a preview, and an address can carry data out
  const options = { ...to, unfurl_links: false, unfurl_media: false }
  const markdown = calmMarkdown(text)
  if (markdown.length <= MAX_MARKDOWN && !losesCells(text)) {
    try {
      return await client.chat.postMessage({ ...options, markdown_text: markdown })
    } catch (err) {
      if (!NOT_AS_MARKDOWN.includes(slackError(err) ?? '')) throw err
    }
  }
  return client.chat.postMessage({ ...options, text: calmText(text) })
}

interface Target {
  channel: Channel
  thread: string | null
  /** Rules are looked up for these: the channel, or the person in a direct message */
  ids: string[]
  /** Someone who is not a member of the workspace would read it */
  outside: boolean
  name: string
  /** When the message was written that this one answers */
  since: string | null
}

async function resolve(db: DB, app: SlackApp, input: SlackSendInput): Promise<Target> {
  let { to } = input
  let thread = input.thread ?? null
  let since: string | null = null
  if (to.startsWith('smg_')) {
    const original = await find(db, app.organizationId, app.agentId, to)
    to = original.channel
    // Below the message, in direct messages too: there Slack opens a thread as soon as it shows that the agent works, so
    // that is where the person looks and writes on, and it keeps what belongs together for the agent
    thread = original.threadTs ?? original.ts
    since = original.createdAt
  }
  return withApp(db, app, async (client) => {
    let channel: Channel
    if (/^[@UW]/.test(to)) {
      const { id } = await findPerson(client, app, to)
      const opened = await client.conversations.open({ users: id })
      channel = { id: opened.channel!.id!, name: id, type: 'direct', outside: false, member: true, user: id }
    } else {
      channel = await findChannel(client, to)
    }
    if (channel.type !== 'direct') return { channel, thread, ids: [channel.id], outside: channel.outside, name: channel.name, since }
    const other = channel.user ? await person(client, app, channel.user) : null
    return {
      channel, thread, ids: [channel.id, ...(channel.user ? [channel.user] : [])], outside: channel.outside || !other || other.outside, // A name can be copied, so an outsider is shown with the id
      name: !other ? channel.id : other.outside ? `@${other.name} (${other.id}, outside your workspace)` : `@${other.name}`,
      since,
    }
  }).catch((err) => {
    const error = slackError(err)
    throw error ? refused(error) : err
  })
}

/** Whether a message may go out. The order is that of email: blocks for everyone, the rest only for an agent's own key. */
async function judge(db: DB, agent: Agent, target: Target, text: string, asAgent: boolean, approved: boolean): Promise<Hold | null> {
  const rule = await slackRule(db, agent, target.ids, 'outbound')
  if (rule?.action === 'block') throw new ForbiddenError(`A contact rule blocks writing to ${target.name}`, 'recipient_blocked')
  if (!asAgent || approved) return null
  if (agent.outboundPolicy === 'rules_only' && rule?.action !== 'allow') {
    throw new ForbiddenError(`This agent may only write to allowed contacts, and ${target.name} is not one`, 'recipient_not_allowed')
  }

  const limits = { ...DEFAULT_LIMITS, ...agent.limits }
  const recent = await db
    .select({ text: slackMessages.text, threadTs: slackMessages.threadTs, createdAt: slackMessages.createdAt })
    .from(slackMessages)
    .where(
      inOrganization(
        slackMessages, agent.organizationId, eq(slackMessages.agentId, agent.id), eq(slackMessages.direction, 'outbound'),
        eq(slackMessages.channel, target.channel.id), gte(slackMessages.createdAt, ago(HOUR)), inArray(slackMessages.status, ['sending', 'sent', 'unknown']),
      ),
    )
  const sent = await db
    .select({ createdAt: slackMessages.createdAt })
    .from(slackMessages)
    .where(
      inOrganization(
        slackMessages, agent.organizationId, eq(slackMessages.agentId, agent.id), eq(slackMessages.direction, 'outbound'),
        gte(slackMessages.createdAt, ago(24 * HOUR)), inArray(slackMessages.status, ['sending', 'sent', 'unknown']),
      ),
    )
  if (sent.length >= limits.messagesPerDay) {
    throw new AppError('rate_limit_error', `This agent has sent ${sent.length} messages in Slack in the last day, which is its limit`, 'day_limit', 429)
  }
  const lastHour = sent.filter((message) => message.createdAt >= ago(HOUR)).length
  if (lastHour >= limits.messagesPerHour) {
    throw new AppError('rate_limit_error', `This agent has sent ${lastHour} messages in Slack in the last hour, which is its limit`, 'hour_limit', 429)
  }
  const here = recent.filter((message) => message.threadTs === target.thread)
  // The same answer to another question, such as a short yes, is not a repetition
  if (here.some((message) => message.text === text && message.createdAt >= ago(HOUR / 6) && message.createdAt > (target.since ?? ''))) {
    throw new ConflictError(`The same message was sent to ${target.name} in the last ten minutes`, 'duplicate_message')
  }
  const [limit, code] = target.thread
    ? [limits.turnsPerThreadPerHour, 'turn_limit']
    : [limits.perRecipientPerHour, 'recipient_limit']
  if (here.length >= limit) {
    throw new AppError('rate_limit_error', `This agent has sent ${here.length} messages ${target.thread ? 'in this thread' : `to ${target.name}`} in the last hour`, code, 429)
  }
  // As with email, whoever it goes to: a channel is read by many, and what was posted there stays
  const finding = outboundFinding({ text })
  if (finding) return { kind: 'hold', why: finding, recipients: [target.channel.user ?? target.channel.id] }
  if (target.outside && agent.outboundPolicy === 'approve_new' && rule?.action !== 'allow') {
    return { kind: 'hold', why: 'outside_workspace', recipients: [target.channel.user ?? target.channel.id] }
  }
  return null
}

interface SlackSender {
  actor: string
  asAgent: boolean
  approved?: boolean
}

export function sendSlackMessage(db: DB, organizationId: string, agentId: string, input: SlackSendInput, sender: SlackSender): Promise<SlackSendResult> {
  return oneAtATime(`slack:${agentId}`, () => send(db, organizationId, agentId, input, sender))
}

async function send(db: DB, organizationId: string, agentId: string, input: SlackSendInput, sender: SlackSender): Promise<SlackSendResult> {
  const [agent] = await db.select().from(agents).where(inOrganization(agents, organizationId, eq(agents.id, agentId))).limit(1)
  if (!agent) throw new NotFoundError('Agent', agentId)
  if (agent.status === 'paused') throw new ForbiddenError('This agent is paused', 'agent_paused')

  const repeated = async () => {
    if (!input.messageId) return null
    const [message] = await db
      .select()
      .from(slackMessages)
      .where(inOrganization(slackMessages, organizationId, eq(slackMessages.agentId, agentId), eq(slackMessages.messageId, input.messageId)))
      .limit(1)
    if (!message) return null
    if (message.text !== input.text) throw new ConflictError(`The messageId '${input.messageId}' was already used for something else`, 'message_id_reused')
    return { held: false as const, message: present(message) }
  }
  const before = await repeated()
  if (before) return before

  const app = await connectedApp(db, organizationId, agentId)
  const target = await resolve(db, app, input)
  let hold: Hold | null
  try {
    hold = await judge(db, agent, target, input.text, sender.asAgent, sender.approved ?? false)
  } catch (err) {
    if (err instanceof AppError) {
      await audit(db, organizationId, { actor: sender.actor, action: 'message.refused', agentId, target: target.name, detail: { code: err.code, channel: 'slack' } })
    }
    throw err
  }
  if (hold) {
    return { held: true, hold, input: { to: [target.channel.id], text: input.text, toName: target.name, ...(target.thread ? { thread: target.thread } : {}) } }
  }

  const id = generateId('slackMessage')
  try {
    await db.insert(slackMessages).values({
      id, organizationId, agentId, direction: 'outbound', channel: target.channel.id, channelType: target.channel.type, threadTs: target.thread,
      text: input.text, status: 'sending', messageId: input.messageId ?? null,
    })
  } catch (err) {
    const winner = isUniqueViolation(err, 'slack_messages.message_id') ? await repeated() : null
    if (winner) return winner
    throw err
  }

  let status: 'sent' | 'unknown' = 'sent'
  let ts: string | null = null
  try {
    const reply = await withApp(db, app, (client) => post(client, input.text, { channel: target.channel.id, ...(target.thread ? { thread_ts: target.thread } : {}) }))
    ts = reply.ts ?? null
  } catch (err) {
    const error = slackError(err)
    if (error) {
      // Its messageId is given back, so the agent can try again with it
      await db.update(slackMessages).set({ status: 'failed', messageId: null }).where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id)))
      throw refused(error)
    }
    // No answer: it may have been posted. Saying so is better than posting it twice
    status = 'unknown'
  }
  await db.update(slackMessages).set({ status, ts }).where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, id)))
  if (input.to.startsWith('smg_')) {
    await db.update(slackMessages).set({ status: 'taken' }).where(inOrganization(slackMessages, organizationId, eq(slackMessages.id, input.to), eq(slackMessages.status, 'new')))
  }
  await audit(db, organizationId, { actor: sender.actor, action: 'message.sent', agentId, target: target.name, detail: { message: id, channel: 'slack', status } })
  await fireWebhooks(db, organizationId, 'slack.message.sent', { agent_id: agentId, message_id: id, channel: target.channel.id, thread: target.thread, status })
  return { held: false, message: present({ ...(await find(db, organizationId, agentId, id)) }) }
}

/** Shows in Slack that the agent works on a message, or stops showing it. It is only a hint, so a refusal is not an error. */
export async function showWorking(db: DB, organizationId: string, agentId: string, messageId: string, working: boolean): Promise<{ shown: boolean }> {
  const message = await find(db, organizationId, agentId, messageId)
  const app = await connectedApp(db, organizationId, agentId)
  try {
    await withApp(db, app, (client) =>
      client.agents.sessions.setStatus({
        channel_id: message.channel, thread_ts: message.threadTs ?? message.ts!, status: working ? 'processing' : 'active',
        ...(message.userId ? { initiator_user_id: message.userId } : {}),
      }),
    )
    return { shown: true }
  } catch (err) {
    if (!slackError(err)) throw err
    return { shown: false }
  }
}

/** Messages whose sender could not be looked up in time are dropped: nobody saw them. */
export async function dropUnchecked(db: DB): Promise<void> {
  // cross-organization: startup cleanup over every organization
  await db.delete(slackMessages).where(and(eq(slackMessages.status, 'checking'), lt(slackMessages.createdAt, ago(24 * HOUR))))
}
