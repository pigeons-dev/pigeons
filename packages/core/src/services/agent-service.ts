import { and, asc, desc, eq, inArray, isNull, ne } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { agents, apiKeys, approvals, contactRules, inboxes, organizations, outsideAgents, webhooks, type AgentLimits } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { requireOwnDomain } from './domain-policy.js'
import { DEFAULT_LIMITS } from './policy.js'
import { disconnectSlack } from './slack/apps.js'
import { closeTasksOf } from './tasks.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { isUniqueViolation } from '../utils/db-errors.js'
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

type AgentRow = InferSelectModel<typeof agents>
type Mailbox = { id: string; emailAddress: string; agentId: string | null }

export const HANDLE_PATTERN = /^[a-z][a-z0-9-]{1,39}$/
/** `/v1/agents/me` is the calling key's own agent */
const RESERVED_HANDLES = new Set(['me'])

/** What happens when no contact rule matches. See services/policy.ts */
export interface AgentPolicy {
  /** `verified_only` keeps mail whose sender nobody could confirm from the agent, `rules_only` everything no rule allows */
  inbound?: 'allow' | 'verified_only' | 'rules_only'
  outbound?: 'allow' | 'approve_new' | 'rules_only'
  /** Mail that looks like an attempt to steer the agent is only labelled, or held until an operator has looked at it */
  screening?: 'label' | 'hold'
}

export interface CreateAgentInput {
  handle: string
  name?: string
  description?: string
  labels?: string[]
  metadata?: Record<string, unknown>
  policy?: AgentPolicy
  limits?: AgentLimits
  /** An address, null for no mailbox, or left out to use the organization's default domain */
  email?: string | null
}

export interface UpdateAgentInput {
  handle?: string
  name?: string
  description?: string | null
  labels?: string[]
  metadata?: Record<string, unknown>
  status?: 'active' | 'paused'
  policy?: AgentPolicy
  limits?: AgentLimits | null
  /** Gives a mailbox to an agent that has none */
  email?: string
}

function present(agent: AgentRow, mailbox: Mailbox | undefined) {
  const { inboundPolicy, outboundPolicy, inboundScreening, limits, a2aEnabled: _a2aEnabled, ...rest } = agent
  return {
    ...rest,
    labels: agent.labels ?? [],
    policy: { inbound: inboundPolicy, outbound: outboundPolicy, screening: inboundScreening },
    limits: { ...DEFAULT_LIMITS, ...limits },
    email: mailbox ? { address: mailbox.emailAddress, inboxId: mailbox.id } : null,
  }
}

function requireHandle(handle: string) {
  if (!HANDLE_PATTERN.test(handle)) {
    throw new ValidationError(
      'A handle is 2 to 40 lowercase letters, digits and hyphens, and starts with a letter',
      'invalid_handle',
    )
  }
  if (RESERVED_HANDLES.has(handle)) throw new ValidationError(`The handle '${handle}' is reserved`, 'invalid_handle')
}

const handleTaken = (handle: string) => new ConflictError(`An agent with the handle '${handle}' already exists`, 'handle_taken')
const addressTaken = (address: string) => new ConflictError(`The address '${address}' is already in use`, 'address_taken')

/** Two requests can pass the checks at the same moment. The unique index decides, and the loser gets a 409. */
function asConflict(err: unknown, handle: string, address?: string | null): unknown {
  if (isUniqueViolation(err, 'agents.handle')) return handleTaken(handle)
  if (address && isUniqueViolation(err, 'inboxes.email_address')) return addressTaken(address)
  return err
}

/** An agent and an outside agent never share a handle, or a task could reach the wrong one. */
async function requireNoOutsideAgent(db: DB, organizationId: string, handle: string) {
  const [taken] = await db
    .select({ id: outsideAgents.id })
    .from(outsideAgents)
    .where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.handle, handle)))
    .limit(1)
  if (taken) throw new ConflictError(`An outside agent is already called '${handle}'`, 'handle_taken')
}

async function requireFreeAddress(db: DB, address: string) {
  // cross-organization: an address receives mail for one mailbox on the whole server
  const [existing] = await db.select({ id: inboxes.id }).from(inboxes).where(eq(inboxes.emailAddress, address)).limit(1)
  if (existing) throw addressTaken(address)
}

async function mailboxesOf(db: DB, organizationId: string, agentIds: string[]): Promise<Map<string, Mailbox>> {
  if (agentIds.length === 0) return new Map()
  const rows = await db
    .select({ id: inboxes.id, emailAddress: inboxes.emailAddress, agentId: inboxes.agentId })
    .from(inboxes)
    .where(inOrganization(inboxes, organizationId, inArray(inboxes.agentId, agentIds)))
  return new Map(rows.map((row) => [row.agentId!, row]))
}

/** Finds an agent by its id or its handle. Handles cannot contain an underscore, so the two never overlap. */
async function findAgent(db: DB, organizationId: string, idOrHandle: string): Promise<AgentRow> {
  const match = idOrHandle.startsWith('agt_') ? eq(agents.id, idOrHandle) : eq(agents.handle, idOrHandle)
  const [agent] = await db.select().from(agents).where(inOrganization(agents, organizationId, match)).limit(1)
  if (!agent) throw new NotFoundError('Agent', idOrHandle)
  return agent
}

export async function getAgent(db: DB, organizationId: string, idOrHandle: string) {
  const agent = await findAgent(db, organizationId, idOrHandle)
  const mailboxes = await mailboxesOf(db, organizationId, [agent.id])
  return present(agent, mailboxes.get(agent.id))
}

export async function createAgent(db: DB, config: Config, organizationId: string, input: CreateAgentInput) {
  requireHandle(input.handle)

  let address = input.email?.toLowerCase() ?? null
  if (input.email === undefined) {
    const [organization] = await db
      .select({ defaultDomain: organizations.defaultDomain })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1)
    if (organization?.defaultDomain) address = `${input.handle}@${organization.defaultDomain}`
  }

  const [existing] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(inOrganization(agents, organizationId, eq(agents.handle, input.handle)))
    .limit(1)
  if (existing) throw handleTaken(input.handle)
  await requireNoOutsideAgent(db, organizationId, input.handle)
  if (address) {
    await requireOwnDomain(db, config, organizationId, address)
    await requireFreeAddress(db, address)
  }

  const id = generateId('agent')
  const name = input.name ?? input.handle
  const insertAgent = db.insert(agents).values({
    id,
    organizationId,
    handle: input.handle,
    name,
    description: input.description ?? null,
    labels: input.labels ?? null,
    metadata: input.metadata ?? null,
    limits: input.limits ?? null,
    ...(input.policy?.inbound ? { inboundPolicy: input.policy.inbound } : {}),
    ...(input.policy?.outbound ? { outboundPolicy: input.policy.outbound } : {}),
    ...(input.policy?.screening ? { inboundScreening: input.policy.screening } : {}),
  })

  try {
    if (address) {
      // One batch, so an agent never ends up without the mailbox it was created with
      await db.batch([
        insertAgent,
        db.insert(inboxes).values({ id: generateId('inbox'), organizationId, agentId: id, name, emailAddress: address }),
      ])
    } else {
      await insertAgent
    }
  } catch (err) {
    throw asConflict(err, input.handle, address)
  }

  return getAgent(db, organizationId, id)
}

export async function listAgents(
  db: DB,
  organizationId: string,
  opts: { limit?: number; cursor?: string; status?: string; labels?: string[] } = {},
) {
  const limit = pageSize(opts.limit)
  const matching = []
  let cursor = opts.cursor
  let exhausted = false

  // Labels are filtered after reading, so keep reading until the page is full or there is nothing left
  while (matching.length <= limit && !exhausted) {
    const rows = await db
      .select()
      .from(agents)
      .where(
        inOrganization(
          agents,
          organizationId,
          afterCursor(agents, cursor),
          opts.status ? eq(agents.status, opts.status as AgentRow['status']) : undefined,
        ),
      )
      .orderBy(desc(agents.createdAt), desc(agents.id))
      .limit(100)
    exhausted = rows.length < 100
    if (rows.length > 0) cursor = encodeCursor(rows[rows.length - 1])
    matching.push(...rows.filter((row) => (opts.labels ?? []).every((label) => row.labels?.includes(label))))
  }

  const hasMore = matching.length > limit
  const page = matching.slice(0, limit)
  const mailboxes = await mailboxesOf(db, organizationId, page.map((agent) => agent.id))
  return {
    data: page.map((agent) => present(agent, mailboxes.get(agent.id))),
    has_more: hasMore,
    next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
  }
}

export async function updateAgent(
  db: DB,
  config: Config,
  organizationId: string,
  idOrHandle: string,
  input: UpdateAgentInput,
) {
  const agent = await findAgent(db, organizationId, idOrHandle)
  const address = input.email?.toLowerCase()

  const updates: Partial<AgentRow> = {}
  if (input.handle !== undefined && input.handle !== agent.handle) {
    requireHandle(input.handle)
    await requireNoOutsideAgent(db, organizationId, input.handle)
    updates.handle = input.handle
  }
  if (input.name !== undefined) updates.name = input.name
  if (input.description !== undefined) updates.description = input.description
  if (input.labels !== undefined) updates.labels = input.labels
  if (input.metadata !== undefined) updates.metadata = input.metadata
  if (input.status !== undefined) updates.status = input.status
  if (input.policy?.inbound) updates.inboundPolicy = input.policy.inbound
  if (input.policy?.outbound) updates.outboundPolicy = input.policy.outbound
  if (input.policy?.screening) updates.inboundScreening = input.policy.screening
  if (input.limits !== undefined) updates.limits = input.limits && { ...agent.limits, ...input.limits }

  let addMailbox = false
  if (address) {
    const current = (await mailboxesOf(db, organizationId, [agent.id])).get(agent.id)
    if (current && current.emailAddress !== address) {
      throw new UnprocessableError(`This agent's address is '${current.emailAddress}' and cannot be changed`, 'address_fixed')
    }
    if (!current) {
      await requireOwnDomain(db, config, organizationId, address)
      await requireFreeAddress(db, address)
      addMailbox = true
    }
  }

  try {
    const write = db
      .update(agents)
      .set({ ...updates, updatedAt: new Date().toISOString() })
      .where(inOrganization(agents, organizationId, eq(agents.id, agent.id)))
    if (addMailbox) {
      await db.batch([
        write,
        db.insert(inboxes).values({
          id: generateId('inbox'),
          organizationId,
          agentId: agent.id,
          name: input.name ?? agent.name,
          emailAddress: address!,
        }),
      ])
    } else {
      await write
    }
  } catch (err) {
    throw asConflict(err, input.handle ?? agent.handle, address)
  }

  return getAgent(db, organizationId, agent.id)
}

/** Deletes the agent and its keys. Its mailbox is archived, so the mail stays and the address is not reused. */
export async function deleteAgent(db: DB, organizationId: string, idOrHandle: string) {
  const agent = await findAgent(db, organizationId, idOrHandle)
  await closeTasksOf(db, organizationId, agent.id)
  await disconnectSlack(db, organizationId, agent.id, 'system')
  await db.batch([
    db
      .update(inboxes)
      .set({ status: 'archived', catchAll: false, agentId: null })
      .where(inOrganization(inboxes, organizationId, eq(inboxes.agentId, agent.id))),
    db.delete(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.agentId, agent.id))),
    db.delete(contactRules).where(inOrganization(contactRules, organizationId, eq(contactRules.agentId, agent.id))),
    db.delete(contactRules).where(inOrganization(contactRules, organizationId, eq(contactRules.matchType, 'agent'), eq(contactRules.match, agent.id))),
    db.delete(outsideAgents).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.agentId, agent.id))),
    db.delete(webhooks).where(inOrganization(webhooks, organizationId, eq(webhooks.agentId, agent.id))),
    db
      .update(approvals)
      .set({ status: 'canceled' })
      .where(inOrganization(approvals, organizationId, eq(approvals.agentId, agent.id), eq(approvals.status, 'pending'))),
    db.delete(agents).where(inOrganization(agents, organizationId, eq(agents.id, agent.id))),
  ])
  return { id: agent.id, deleted: true }
}

/** The mailbox an agent sends and receives with. */
export async function requireMailbox(db: DB, organizationId: string, idOrHandle: string): Promise<string> {
  const agent = await findAgent(db, organizationId, idOrHandle)
  const mailbox = (await mailboxesOf(db, organizationId, [agent.id])).get(agent.id)
  if (!mailbox) {
    throw new UnprocessableError(`The agent '${agent.handle}' has no mailbox. Add one by updating its email`, 'no_mailbox')
  }
  return mailbox.id
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** A free handle for a mailbox: `support`, then `support-example-com`, then `support-example-com-2` and so on. */
export async function handleForAddress(db: DB, organizationId: string, address: string): Promise<string> {
  const at = address.lastIndexOf('@')
  let local = slug(address.slice(0, at))
  if (!/^[a-z]/.test(local)) local = `agent-${local}`.replace(/-+$/, '')

  const fit = (base: string, suffix = '') => base.slice(0, 40 - suffix.length).replace(/-+$/, '') + suffix
  const full = `${local}-${slug(address.slice(at + 1))}`

  for (let attempt = 0; ; attempt++) {
    const handle = attempt === 0 ? fit(local) : attempt === 1 ? fit(full) : fit(full, `-${attempt}`)
    if (!HANDLE_PATTERN.test(handle) || RESERVED_HANDLES.has(handle)) continue
    const [taken] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(inOrganization(agents, organizationId, eq(agents.handle, handle)))
      .limit(1)
    const [outside] = await db
      .select({ id: outsideAgents.id })
      .from(outsideAgents)
      .where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.handle, handle)))
      .limit(1)
    if (!taken && !outside) return handle
  }
}

/**
 * Gives an agent to every mailbox that has none, for databases from before agents existed. Runs at each start and
 * finds nothing to do after the first. Archived mailboxes are deleted ones, so they are left alone.
 */
export async function createAgentsForMailboxes(db: DB): Promise<number> {
  const mailboxes = await db
    .select()
    .from(inboxes)
    // cross-organization: startup upgrade over every organization
    .where(and(isNull(inboxes.agentId), ne(inboxes.status, 'archived')))
    .orderBy(asc(inboxes.createdAt))

  for (const mailbox of mailboxes) {
    const { organizationId } = mailbox
    const id = generateId('agent')
    await db.batch([
      db.insert(agents).values({
        id,
        organizationId,
        handle: await handleForAddress(db, organizationId, mailbox.emailAddress),
        name: mailbox.name,
        description: mailbox.description,
        labels: mailbox.labels,
      }),
      // the inbox itself did not change, so it keeps its time of last update
      db.update(inboxes).set({ agentId: id, updatedAt: mailbox.updatedAt }).where(inOrganization(inboxes, organizationId, eq(inboxes.id, mailbox.id))),
    ])
  }
  return mailboxes.length
}
