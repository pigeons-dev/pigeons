import { randomBytes } from 'node:crypto'
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { agents, approvalLinks, approvals, inboxMessages, inboxes, jobs, organizations, type HeldMessage } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { createContactRule, isPublicMailDomain } from './contact-rules.js'
import { heldMessages, unannounced } from './screening.js'
import { domainOf } from './domain-policy.js'
import { sendEmail } from './email-sender.js'
import { requireRoomForWaitingFiles, storeAttachments, type Attachment } from './attachments.js'
import { sendInboxMessage, type Hold } from './inbox-sender.js'
import { sendSlackMessage } from './slack/messages.js'
import { planNotice } from './slack/notices.js'
import { fireWebhooks, type WebhookEvent } from './webhook-service.js'
import { hashApiKey } from '../utils/crypto.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { AppError, ConflictError, NotFoundError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import { oneLine } from '../utils/validation.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

type Approval = InferSelectModel<typeof approvals>

export const MAX_WAIT_HOURS = 72
/** Messages of one agent that can wait at the same time. Nobody reads more, and a flood would bury the real ones */
const MAX_WAITING = 100
/** Messages held within this time of the last email are gathered into the next one */
const GATHER_MS = 10 * 60 * 1000

/** How long an approved message can take to send. After that, sending was cut short, such as by a restart */
const SENDING_MS = 5 * 60 * 1000

/**
 * Silence never means yes: once the time is up, a pending approval counts as expired, whatever the row says.
 * And "approved" means sent: while the message is on its way there is no outcome yet, since sending can still fail.
 */
function present(approval: Approval) {
  const { notifiedAt: _notifiedAt, ...rest } = approval
  const sending =
    approval.status === 'approved' && !approval.messageId && Date.now() - new Date(approval.decidedAt!).getTime() < SENDING_MS
  if (sending) return { ...rest, status: 'pending' as const, decidedAt: null, decidedBy: null }
  const expired = approval.status === 'pending' && approval.expiresAt <= new Date().toISOString()
  return { ...rest, status: expired ? ('expired' as const) : approval.status }
}

export type PresentedApproval = ReturnType<typeof present>

const eventData = (approval: Approval) => ({
  approval_id: approval.id,
  agent_id: approval.agentId,
  ...(approval.inboxId ? { inbox_id: approval.inboxId } : {}),
  status: approval.status,
  ...(approval.messageId ? { message_id: approval.messageId } : {}),
})

export async function holdMessage(
  db: DB,
  organizationId: string,
  held: {
    agentId: string
    channel?: Approval['channel']
    inboxId: string | null
    hold: Hold
    input: HeldMessage
    /** Files the message would take along */
    files?: Attachment[]
    reason?: string
    expiresInHours?: number
    actor: string
  },
): Promise<PresentedApproval> {
  const [{ waiting }] = await db
    .select({ waiting: count() })
    .from(approvals)
    .where(inOrganization(approvals, organizationId, eq(approvals.agentId, held.agentId), eq(approvals.status, 'pending')))
  if (waiting >= MAX_WAITING) {
    throw new AppError('rate_limit_error', `${waiting} messages of this agent already wait for approval. Wait for decisions, or cancel some`, 'too_many_held', 429)
  }

  const id = generateId('approval')
  const hours = Math.min(held.expiresInHours ?? MAX_WAIT_HOURS, MAX_WAIT_HOURS)
  const expiresAt = new Date(Date.now() + hours * 3_600_000).toISOString()
  const others = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(inOrganization(approvals, organizationId, eq(approvals.agentId, held.agentId), eq(approvals.status, 'pending')))
  await requireRoomForWaitingFiles(db, organizationId, { type: 'approval', ids: others.map((other) => other.id) }, held.files ?? [])
  const kept = await storeAttachments(db, organizationId, { type: 'approval', id }, held.files ?? [])
  await db.insert(approvals).values({
    id,
    organizationId,
    agentId: held.agentId,
    channel: held.channel ?? 'email',
    inboxId: held.inboxId,
    why: held.hold.why,
    recipients: held.hold.recipients,
    reason: held.reason ?? null,
    message: kept.length > 0 ? { ...held.input, attachments: kept } : held.input,
    expiresAt,
  })
  const approval = await find(db, organizationId, id)
  await db.insert(jobs).values({
    id: generateId('job'), organizationId, type: 'approval.expire', payload: { approvalId: id }, runAt: expiresAt,
  })
  await scheduleNotice(db, organizationId)
  await planNotice(db, organizationId, held.agentId, 'approvals', id)
  await audit(db, organizationId, {
    actor: held.actor, action: 'message.held', agentId: held.agentId, target: held.hold.recipients.join(', '), detail: { approval: id, why: held.hold.why },
  })
  await fireWebhooks(db, organizationId, 'message.held', eventData(approval))
  return present(approval)
}

async function find(db: DB, organizationId: string, id: string, agentId?: string): Promise<Approval> {
  const [approval] = await db
    .select()
    .from(approvals)
    .where(inOrganization(approvals, organizationId, eq(approvals.id, id), agentId ? eq(approvals.agentId, agentId) : undefined))
    .limit(1)
  if (!approval) throw new NotFoundError('Approval', id)
  return approval
}

/** One approval. With `waitSeconds` the answer comes as soon as there is a decision, or when the time is up. */
export async function getApproval(
  db: DB,
  organizationId: string,
  id: string,
  opts: { agentId?: string; waitSeconds?: number; closed?: () => boolean } = {},
): Promise<PresentedApproval> {
  const until = Date.now() + Math.min(opts.waitSeconds ?? 0, 30) * 1000
  for (;;) {
    const approval = present(await find(db, organizationId, id, opts.agentId))
    if (approval.status !== 'pending' || Date.now() >= until || opts.closed?.()) return approval
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, until - Date.now())))
  }
}

export async function listApprovals(
  db: DB,
  organizationId: string,
  opts: { status?: string; agentId?: string; limit?: number; cursor?: string } = {},
) {
  const limit = pageSize(opts.limit)
  const rows = await db
    .select()
    .from(approvals)
    .where(
      inOrganization(
        approvals,
        organizationId,
        opts.agentId ? eq(approvals.agentId, opts.agentId) : undefined,
        opts.status ? eq(approvals.status, opts.status as Approval['status']) : undefined,
        opts.status === 'pending' ? gt(approvals.expiresAt, new Date().toISOString()) : undefined,
        afterCursor(approvals, opts.cursor),
      ),
    )
    .orderBy(desc(approvals.createdAt), desc(approvals.id))
    .limit(limit + 1)
  const data = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data: data.map(present), has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

/**
 * Moves an approval out of `pending`, exactly once. Two people, or two clicks, can decide at the same moment: only
 * one of the updates finds it still pending.
 */
async function settle(
  db: DB,
  organizationId: string,
  id: string,
  decision: { status: 'approved' | 'rejected' | 'canceled'; by: string; reason?: string | null },
): Promise<Approval> {
  const now = new Date().toISOString()
  const claimed = await db
    .update(approvals)
    .set({ status: decision.status, decidedAt: now, decidedBy: decision.by, decisionReason: decision.reason ?? null })
    .where(inOrganization(approvals, organizationId, eq(approvals.id, id), eq(approvals.status, 'pending'), gt(approvals.expiresAt, now)))
    .returning()
  if (claimed.length > 0) return claimed[0]
  const { status } = await find(db, organizationId, id)
  throw new ConflictError(`This approval is already ${status === 'pending' ? 'expired' : status}`, 'approval_closed')
}

export type Scope = 'address' | 'domain'

/** Turns "always allow" or "always block" into contact rules for the addresses a message was held for. */
async function remember(db: DB, approval: Approval, action: 'allow' | 'block', scope: Scope, actor: string) {
  const targets = new Set(approval.recipients.map((address) => (scope === 'domain' ? domainOf(address) : address)))
  for (const match of targets) {
    try {
      await createContactRule(db, approval.organizationId, approval.agentId, { action, match, direction: 'outbound' }, actor)
    } catch (err) {
      // An earlier rule for the same contact already says something, and it stays in charge
      if (!(err instanceof ConflictError)) throw err
    }
  }
}

export async function approve(
  db: DB,
  config: Config,
  organizationId: string,
  id: string,
  decision: { by: string; allow?: Scope; subject?: string; text?: string; html?: string },
): Promise<PresentedApproval> {
  const pending = await find(db, organizationId, id)
  if (pending.channel === 'slack' && decision.allow === 'domain') {
    throw new ValidationError('A Slack contact has no domain. Allow the address instead')
  }
  if (decision.allow === 'domain') {
    const open = pending.recipients.map(domainOf).find(isPublicMailDomain)
    if (open) throw new ValidationError(`Anyone can have an address at ${open}. Allow the address instead`, 'public_mail_domain')
  }

  const approval = await settle(db, organizationId, id, { status: 'approved', by: decision.by })
  const edits = Object.fromEntries(
    (['subject', 'text', 'html'] as const).filter((field) => decision[field] !== undefined).map((field) => [field, decision[field]]),
  )
  const message = { ...approval.message, ...edits }
  let messageId: string
  try {
    const filesFrom = approval.message.attachments?.length ? { type: 'approval' as const, id } : undefined
    const sender = { actor: decision.by, asAgent: true, approved: true, filesFrom }
    const result =
      approval.channel === 'slack'
        ? await sendSlackMessage(db, organizationId, approval.agentId, { to: message.to[0], text: message.text ?? '', thread: message.thread }, sender)
        : await sendInboxMessage(db, config, organizationId, approval.inboxId!, message, sender)
    if (result.held || !result.message) throw new Error('An approved message was held again')
    messageId = result.message.id
  } catch (err) {
    // Nothing was sent, so the person can try again once the cause is fixed
    await db
      .update(approvals)
      .set({ status: 'pending', decidedAt: null, decidedBy: null })
      .where(inOrganization(approvals, organizationId, eq(approvals.id, id)))
    throw err
  }
  // From here on it was sent, so whatever fails, the approval never opens again. The message id comes last: it tells
  // a waiting agent that all is done, and its next message to the same person then finds the new rule.
  try {
    if (decision.allow) await remember(db, approval, 'allow', decision.allow, decision.by)
  } finally {
    await db.update(approvals).set({ messageId, message }).where(inOrganization(approvals, organizationId, eq(approvals.id, id)))
  }
  return finish(db, organizationId, id, 'message.approved', decision.by, { edited: Object.keys(edits), allowed: decision.allow })
}

export async function reject(
  db: DB,
  organizationId: string,
  id: string,
  decision: { by: string; reason?: string; block?: Scope },
): Promise<PresentedApproval> {
  if (decision.block === 'domain' && (await find(db, organizationId, id)).channel === 'slack') {
    throw new ValidationError('A Slack contact has no domain. Block the address instead')
  }
  const approval = await settle(db, organizationId, id, { status: 'rejected', by: decision.by, reason: decision.reason })
  if (decision.block) await remember(db, approval, 'block', decision.block, decision.by)
  return finish(db, organizationId, id, 'message.rejected', decision.by, { blocked: decision.block })
}

/** The agent, or an operator, no longer wants the message sent. */
export async function cancel(db: DB, organizationId: string, id: string, by: string, agentId?: string): Promise<PresentedApproval> {
  await find(db, organizationId, id, agentId)
  await settle(db, organizationId, id, { status: 'canceled', by })
  return finish(db, organizationId, id, 'message.canceled', by, {})
}

async function finish(db: DB, organizationId: string, id: string, event: WebhookEvent, actor: string, detail: Record<string, unknown>) {
  const approval = await find(db, organizationId, id)
  await audit(db, organizationId, {
    actor, action: event, agentId: approval.agentId, target: approval.recipients.join(', '), detail: { approval: id, ...detail },
  })
  await fireWebhooks(db, organizationId, event, eventData(approval))
  await planNotice(db, organizationId, approval.agentId, 'approvals', id)
  return present(approval)
}

/** Closes an approval nobody answered. The message is not sent. */
export async function expireApproval(db: DB, id: string): Promise<void> {
  const [approval] = await db
    .select()
    .from(approvals)
    // cross-organization: the job names the approval, and everything after this stays in its organization
    .where(eq(approvals.id, id))
    .limit(1)
  if (!approval || approval.status !== 'pending' || approval.expiresAt > new Date().toISOString()) return
  const closed = await db
    .update(approvals)
    .set({ status: 'expired' })
    .where(inOrganization(approvals, approval.organizationId, eq(approvals.id, id), eq(approvals.status, 'pending')))
    .returning()
  if (closed.length > 0) await finish(db, approval.organizationId, id, 'message.expired', 'system', {})
}

// ---------------------------------------------------------------------------
// Telling the approver
// ---------------------------------------------------------------------------

/** Plans one email for everything waiting. The first goes out at once, and later ones are gathered. */
export async function scheduleNotice(db: DB, organizationId: string): Promise<void> {
  const [organization] = await db
    .select({ approverEmail: organizations.approverEmail })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1)
  if (!organization?.approverEmail) return

  const [planned] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(inOrganization(jobs, organizationId, eq(jobs.type, 'approval.notify'), eq(jobs.status, 'pending')))
    .limit(1)
  if (planned) return

  const [last] = await db
    .select({ notifiedAt: approvals.notifiedAt })
    .from(approvals)
    .where(inOrganization(approvals, organizationId, isNotNull(approvals.notifiedAt)))
    .orderBy(desc(approvals.notifiedAt))
    .limit(1)
  // Held mail is gathered the same way, or a stranger could have an email sent to the approver for each one they write
  const [lastReview] = await db
    .select({ notifiedAt: inboxMessages.reviewNotifiedAt })
    .from(inboxMessages)
    .where(inOrganization(inboxMessages, organizationId, isNotNull(inboxMessages.reviewNotifiedAt)))
    .orderBy(desc(inboxMessages.reviewNotifiedAt))
    .limit(1)
  const latest = [last?.notifiedAt, lastReview?.notifiedAt].filter((time): time is string => Boolean(time)).sort().at(-1)
  const next = latest ? new Date(latest).getTime() + GATHER_MS : 0
  await db.insert(jobs).values({
    id: generateId('job'),
    organizationId,
    type: 'approval.notify',
    payload: { organizationId },
    runAt: new Date(Math.max(Date.now(), next)).toISOString(),
  })
}

const publicUrl = (config: Config) =>
  config.baseUrl?.toLowerCase().startsWith('https://') ? config.baseUrl.replace(/\/+$/, '') : null

/** Emails the approver one link to a page with everything that is waiting. */
export async function notifyApprover(db: DB, config: Config, organizationId: string): Promise<void> {
  const [organization] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1)
  if (!organization?.approverEmail) return
  const waiting = await db
    .select()
    .from(approvals)
    .where(
      inOrganization(
        approvals,
        organizationId,
        eq(approvals.status, 'pending'),
        isNull(approvals.notifiedAt),
        gt(approvals.expiresAt, new Date().toISOString()),
      ),
    )
    .orderBy(approvals.createdAt)
    .limit(50)
  const held = await unannounced(db, organizationId)
  if (waiting.length === 0 && held.length === 0) return

  const names = new Map(
    (await db.select({ id: agents.id, handle: agents.handle }).from(agents).where(inOrganization(agents, organizationId))).map((agent) => [agent.id, agent.handle]),
  )
  const mailboxes = new Map(
    (await db.select({ id: inboxes.id, agentId: inboxes.agentId }).from(inboxes).where(inOrganization(inboxes, organizationId))).map((inbox) => [inbox.id, inbox.agentId]),
  )
  const WEEK = 7 * 24 * 3_600_000

  const base = publicUrl(config)
  let link: string | null = null
  if (base) {
    const token = randomBytes(32).toString('base64url')
    await db.insert(approvalLinks).values({
      id: generateId('approvalLink'),
      organizationId,
      tokenHash: hashApiKey(token),
      approvalIds: waiting.map((approval) => approval.id),
      messageIds: held.map((message) => message.id),
      sentTo: organization.approverEmail,
      // Held mail does not expire, and its link works for a week
      expiresAt: [...waiting.map((approval) => approval.expiresAt), ...(held.length > 0 ? [new Date(Date.now() + WEEK).toISOString()] : [])].sort().at(-1)!,
    })
    link = `${base}/v1/a/${token}`
  }

  const lines = waiting.map(
    (approval) =>
      `- ${names.get(approval.agentId) ?? 'An agent'} to ${oneLine(approval.message.toName ?? approval.message.to.join(', '))}: ${oneLine(approval.message.subject ?? '')}${
        approval.message.attachments?.length ? ` (with ${approval.message.attachments.length} file${approval.message.attachments.length === 1 ? '' : 's'})` : ''
      }`,
  )
  // What strangers wrote is named, not quoted: this email goes to a person who decides, and must not carry their text
  const heldLines = held.map(
    (message) => `- For ${names.get(mailboxes.get(message.inboxId) ?? '') ?? 'an agent'}, from ${oneLine(message.from, 100)}${message.trust === 'unverified' ? ' (sender not confirmed)' : ''}`,
  )
  const first = waiting[0]
  const subject =
    waiting.length === 0
      ? `${held.length === 1 ? 'An email' : `${held.length} emails`} for your agents ${held.length === 1 ? 'is' : 'are'} held for review`
      : waiting.length === 1 && held.length === 0
      ? `Approve ${first.channel === 'slack' ? 'a Slack message' : 'an email'} from ${names.get(first.agentId) ?? 'an agent'} to ${oneLine(first.message.toName ?? first.recipients[0], 100)}?`
      : `${waiting.length + held.length} agent messages are waiting for you`
  const withCli = [
    ...waiting.map((approval) => `  pigeons approvals show ${approval.id}`),
    ...held.map((message) => `  pigeons agent held ${names.get(mailboxes.get(message.inboxId) ?? '') ?? '<agent>'}`),
  ]
  await sendEmail(config, {
    from: organization.fromEmail ?? config.fromEmail,
    to: [organization.approverEmail],
    subject,
    text: [
      ...(waiting.length > 0 ? [waiting.length === 1 ? 'An agent wants to send this message:' : 'Agents want to send these messages:', '', ...lines, ''] : []),
      ...(held.length > 0
        ? ['This mail was kept from your agents, because it looks like an attempt to steer them:', '', ...heldLines, '']
        : []),
      link ? `Read and decide: ${link}` : `Read and decide with the CLI:\n${[...new Set(withCli)].join('\n')}`,
      '',
      ...(waiting.length > 0 ? ['Nothing is sent unless you approve it. Without an answer, it is dropped.'] : []),
      ...(held.length > 0 ? ['Held mail stays held until you release or drop it.'] : []),
      ...(link ? ['Anyone with this link can decide for you, so do not forward this email.'] : []),
    ].join('\n'),
  })

  const now = new Date().toISOString()
  if (waiting.length > 0) {
    await db
      .update(approvals)
      .set({ notifiedAt: now })
      .where(inOrganization(approvals, organizationId, inArray(approvals.id, waiting.map((approval) => approval.id))))
  }
  if (held.length > 0) {
    await db
      .update(inboxMessages)
      .set({ reviewNotifiedAt: now, updatedAt: sql`${inboxMessages.updatedAt}` })
      .where(inOrganization(inboxMessages, organizationId, inArray(inboxMessages.id, held.map((message) => message.id))))
  }
}

/** What an approval link gives access to: the approvals of one email, and who it was sent to. */
export async function openLink(db: DB, token: string) {
  const [link] = await db
    .select()
    .from(approvalLinks)
    // cross-organization: the link carries only the token, which belongs to one email
    .where(and(eq(approvalLinks.tokenHash, hashApiKey(token)), gt(approvalLinks.expiresAt, new Date().toISOString())))
    .limit(1)
  if (!link) return null
  const { organizationId } = link
  const [organization] = await db
    .select({ status: organizations.status })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1)
  if (organization?.status !== 'active') return null

  const rows = await db
    .select()
    .from(approvals)
    .where(inOrganization(approvals, organizationId, inArray(approvals.id, link.approvalIds)))
    .orderBy(approvals.createdAt)
  const handles = await db
    .select({ id: agents.id, handle: agents.handle })
    .from(agents)
    .where(inOrganization(agents, organizationId, inArray(agents.id, rows.map((row) => row.agentId))))
  const handleOf = new Map(handles.map((agent) => [agent.id, agent.handle]))
  const messages = await heldMessages(db, organizationId, link.messageIds ?? [])
  const mailboxes = await db.select({ id: inboxes.id, agentId: inboxes.agentId, address: inboxes.emailAddress }).from(inboxes).where(inOrganization(inboxes, organizationId))
  const agentNames = await db.select({ id: agents.id, handle: agents.handle }).from(agents).where(inOrganization(agents, organizationId))
  return {
    organizationId,
    sentTo: link.sentTo,
    approvals: rows.map((row) => ({ ...present(row), agent: handleOf.get(row.agentId) ?? 'deleted agent' })),
    messages: messages.map((message) => {
      const mailbox = mailboxes.find((inbox) => inbox.id === message.inboxId)
      return {
        id: message.id, from: message.from, subject: message.subject, text: message.text, trust: message.trust,
        warnings: message.warnings ?? [], review: message.review!, hasHtml: Boolean(message.html),
        agent: agentNames.find((agent) => agent.id === mailbox?.agentId)?.handle ?? mailbox?.address ?? 'an agent',
      }
    }),
  }
}
