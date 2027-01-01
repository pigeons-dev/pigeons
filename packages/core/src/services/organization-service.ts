import { SESv2Client, DeleteEmailIdentityCommand } from '@aws-sdk/client-sesv2'
import { desc, eq } from 'drizzle-orm'
import {
  DEFAULT_ORGANIZATION_ID,
  agents,
  apiKeys,
  approvalLinks,
  approvals,
  attachments,
  auditLog,
  campaigns,
  contactRules,
  contacts,
  domains,
  emails,
  idempotencyKeys,
  inboxMessages,
  inboxes,
  jobs,
  messagePeople,
  outsideAgents,
  scheduledMessages,
  organizations,
  sendingCounters,
  sequenceEnrollments,
  sequenceSteps,
  sequences,
  slackApps,
  slackMessages,
  subscriptionTopics,
  suppressions,
  taskMessages,
  tasks,
  templates,
  threads,
  webhookDeliveries,
  webhooks,
} from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { createApiKeyRecord } from './api-key-service.js'
import { hasDomain, requireOwnDomain } from './domain-policy.js'
import { DEFAULT_DAILY_RECIPIENTS } from './sending.js'
import { awsClientConfig } from '../utils/aws.js'
import { afterCursor, encodeCursor, pageSize } from '../utils/cursor.js'
import { isUniqueViolation } from '../utils/db-errors.js'
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/** Every table that holds an organization's data. The scope test checks that none is missing. */
export const ORGANIZATION_TABLES = [
  messagePeople,
  agents,
  apiKeys,
  approvalLinks,
  approvals,
  attachments,
  auditLog,
  campaigns,
  contactRules,
  contacts,
  domains,
  emails,
  idempotencyKeys,
  inboxMessages,
  inboxes,
  jobs,
  outsideAgents,
  scheduledMessages,
  sendingCounters,
  sequenceEnrollments,
  sequenceSteps,
  sequences,
  slackApps,
  slackMessages,
  subscriptionTopics,
  suppressions,
  taskMessages,
  tasks,
  templates,
  threads,
  webhookDeliveries,
  webhooks,
] as const

export async function getOrganization(db: DB, id: string) {
  const [organization] = await db.select().from(organizations).where(eq(organizations.id, id)).limit(1)
  if (!organization) throw new NotFoundError('Organization', id)
  return organization
}

async function externalIdTaken(db: DB, externalId: string): Promise<ConflictError> {
  const [existing] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.externalId, externalId))
    .limit(1)
  return new ConflictError(`The external id '${externalId}' belongs to organization '${existing?.id}'`, 'external_id_taken')
}

/** Creates an organization with its first admin key. The key is returned here and cannot be read again. */
export async function createOrganization(
  db: DB,
  input: { name: string; externalId?: string; metadata?: Record<string, unknown>; dailyRecipientLimit?: number | null },
) {
  const id = generateId('organization')
  try {
    await db.insert(organizations).values({
      id,
      name: input.name,
      externalId: input.externalId ?? null,
      metadata: input.metadata ?? null,
      // A new organization has no record yet, and it sends through the account everyone shares
      dailyRecipientLimit: input.dailyRecipientLimit === undefined ? DEFAULT_DAILY_RECIPIENTS : input.dailyRecipientLimit,
    })
  } catch (err) {
    if (input.externalId && isUniqueViolation(err, 'organizations.external_id')) throw await externalIdTaken(db, input.externalId)
    throw err
  }
  const { key } = await createApiKeyRecord(db, id, { name: 'First admin key' })
  return { ...(await getOrganization(db, id)), apiKey: key }
}

export async function listOrganizations(db: DB, opts: { limit?: number; cursor?: string; externalId?: string } = {}) {
  const limit = pageSize(opts.limit)
  const rows = await db
    .select()
    .from(organizations)
    .where(opts.externalId ? eq(organizations.externalId, opts.externalId) : afterCursor(organizations, opts.cursor))
    .orderBy(desc(organizations.createdAt), desc(organizations.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const data = rows.slice(0, limit)
  return { data, has_more: hasMore, next_cursor: hasMore ? encodeCursor(data[data.length - 1]) : null }
}

export async function updateOrganization(
  db: DB,
  id: string,
  input: { name?: string; metadata?: Record<string, unknown>; status?: 'active' | 'suspended'; dailyRecipientLimit?: number | null },
) {
  await getOrganization(db, id)
  await db
    .update(organizations)
    .set({ ...input, updatedAt: new Date().toISOString() })
    .where(eq(organizations.id, id))
  return getOrganization(db, id)
}

/** What an organization sets for itself: the domain new agents get their address on, and its default sender. */
export async function updateOrganizationSettings(
  db: DB,
  config: Config,
  id: string,
  input: { defaultDomain?: string | null; fromEmail?: string | null; approverEmail?: string | null; aiNotice?: string | null; messageRetentionDays?: number | null },
) {
  const settings = { ...input, defaultDomain: input.defaultDomain?.toLowerCase() ?? input.defaultDomain }
  if (settings.defaultDomain && !(await hasDomain(db, id, settings.defaultDomain))) {
    throw new UnprocessableError(
      `The domain '${settings.defaultDomain}' is not registered to this organization. Add it with POST /v1/domains first`,
      'domain_not_registered',
    )
  }
  if (settings.fromEmail) await requireOwnDomain(db, config, id, settings.fromEmail)
  await db
    .update(organizations)
    .set({ ...settings, updatedAt: new Date().toISOString() })
    .where(eq(organizations.id, id))
  return getOrganization(db, id)
}

/** Removes a domain from SES as well, so nobody else can send from it without verifying it again. */
async function releaseDomains(db: DB, config: Config, organizationId: string, names: string[]) {
  const ses = new SESv2Client(awsClientConfig(config))
  for (const name of names) {
    try {
      await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: name }))
    } catch (err: any) {
      if (err.name !== 'NotFoundException') throw err
    }
    await db.delete(domains).where(inOrganization(domains, organizationId, eq(domains.domain, name)))
  }
}

/** Lets the operator take a domain away from an organization that should not hold it. */
export async function removeOrganizationDomain(db: DB, config: Config, organizationId: string, domain: string) {
  await getOrganization(db, organizationId)
  if (!(await hasDomain(db, organizationId, domain))) throw new NotFoundError('Domain', domain)
  await releaseDomains(db, config, organizationId, [domain.toLowerCase()])
  return { domain: domain.toLowerCase(), deleted: true }
}

/** Deletes an organization and everything in it. */
export async function deleteOrganization(db: DB, config: Config, id: string) {
  if (id === DEFAULT_ORGANIZATION_ID) throw new ValidationError('The Default organization cannot be deleted')
  await getOrganization(db, id)

  // Suspended first: its keys stop working and its jobs stop running while it is being taken apart
  await updateOrganization(db, id, { status: 'suspended' })
  const held = await db.select({ domain: domains.domain }).from(domains).where(inOrganization(domains, id))
  await releaseDomains(db, config, id, held.map((row) => row.domain))

  const [first, ...rest] = ORGANIZATION_TABLES.map((table) => db.delete(table).where(inOrganization(table, id)))
  await db.batch([first, ...rest, db.delete(organizations).where(eq(organizations.id, id))])
  return { id, deleted: true }
}
