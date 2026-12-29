import { and, desc, eq, isNull, or } from 'drizzle-orm'
import { contactRules } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

export interface ContactRuleInput {
  action: 'allow' | 'block'
  /** An address, or a domain with or without a leading @ */
  match: string
  direction?: 'inbound' | 'outbound' | 'both'
}

/** Providers where a domain says nothing about who someone is, so allowing the whole domain would allow anyone. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'gmx.de',
  'mail.com', 'zoho.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'web.de', 'fastmail.com',
  'hey.com', 'tutanota.com', 'tuta.com',
])

export function isPublicMailDomain(domain: string): boolean {
  return PUBLIC_MAIL.has(domain.toLowerCase())
}

function parseMatch(value: string): { matchType: 'address' | 'domain'; match: string } {
  const text = value.trim().toLowerCase()
  if (/^[^\s@,;<>]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(text)) return { matchType: 'address', match: text }
  const domain = text.replace(/^@/, '')
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return { matchType: 'domain', match: domain }
  throw new ValidationError(`'${value}' is neither an email address nor a domain`, 'invalid_match')
}

/** Rules of one agent, or of the whole organization when there is no agent. */
const ownedBy = (agentId: string | null) => (agentId ? eq(contactRules.agentId, agentId) : isNull(contactRules.agentId))

export async function createContactRule(
  db: DB,
  organizationId: string,
  agentId: string | null,
  input: ContactRuleInput,
  actor: string,
) {
  const { matchType, match } = parseMatch(input.match)
  const direction = input.direction ?? 'both'
  if (matchType === 'domain' && input.action === 'allow' && isPublicMailDomain(match)) {
    throw new ValidationError(`Anyone can have an address at ${match}. Allow single addresses instead`, 'public_mail_domain')
  }

  const existing = await db
    .select()
    .from(contactRules)
    .where(inOrganization(contactRules, organizationId, ownedBy(agentId), eq(contactRules.match, match)))
  const clash = existing.find((rule) => rule.direction === direction || rule.direction === 'both' || direction === 'both')
  if (clash) {
    if (clash.direction === direction && clash.action === input.action) return clash
    throw new ConflictError(`Rule '${clash.id}' already covers ${match}. Delete it first`, 'rule_exists')
  }

  const id = generateId('contactRule')
  await db.insert(contactRules).values({ id, organizationId, agentId, direction, action: input.action, matchType, match })
  await audit(db, organizationId, {
    actor, action: 'rule.created', agentId, target: match, detail: { rule: id, action: input.action, direction },
  })
  return getContactRule(db, organizationId, agentId, id)
}

async function getContactRule(db: DB, organizationId: string, agentId: string | null, id: string) {
  const [rule] = await db
    .select()
    .from(contactRules)
    .where(inOrganization(contactRules, organizationId, ownedBy(agentId), eq(contactRules.id, id)))
    .limit(1)
  if (!rule) throw new NotFoundError('Contact rule', id)
  return rule
}

/** An agent's list also shows the organization's rules, because they apply to it too. */
export async function listContactRules(db: DB, organizationId: string, agentId: string | null) {
  const data = await db
    .select()
    .from(contactRules)
    .where(
      inOrganization(
        contactRules,
        organizationId,
        agentId ? or(eq(contactRules.agentId, agentId), isNull(contactRules.agentId)) : and(isNull(contactRules.agentId)),
      ),
    )
    .orderBy(desc(contactRules.createdAt), desc(contactRules.id))
  return { data }
}

export async function deleteContactRule(db: DB, organizationId: string, agentId: string | null, id: string, actor: string) {
  const rule = await getContactRule(db, organizationId, agentId, id)
  await db.delete(contactRules).where(inOrganization(contactRules, organizationId, eq(contactRules.id, id)))
  await audit(db, organizationId, {
    actor, action: 'rule.deleted', agentId, target: rule.match, detail: { rule: id, action: rule.action, direction: rule.direction },
  })
  return { id, deleted: true }
}
