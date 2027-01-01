import { and, asc, eq, isNotNull } from 'drizzle-orm'
import { agents, organizations, outsideAgents } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { HANDLE_PATTERN } from '../agent-service.js'
import { audit } from '../audit.js'
import { closeTasksOf, type OutsideAgent } from '../tasks.js'
import { generateApiKey, hashApiKey } from '../../utils/crypto.js'
import { isUniqueViolation } from '../../utils/db-errors.js'
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors.js'
import { generateId } from '../../utils/id.js'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../../utils/secret-box.js'
import { readCard } from './client.js'
import type { DB } from '../../db/index.js'
import type { Config } from '../../config.js'

type OurAgent = { id: string; handle: string }

const context = (id: string) => `outside:${id}`
export const credentialOf = (contact: OutsideAgent) => (contact.credential ? decryptSecret(contact.credential, context(contact.id)).value : null)

/** Stores every key for another server under the current encryption key. Runs at startup. */
export async function encryptStoredOutsideKeys(db: DB): Promise<{ updated: number; unreadable: number }> {
  const result = { updated: 0, unreadable: 0 }
  // cross-organization: the encryption key is the server's, so every stored secret is moved to it
  for (const row of await db.select().from(outsideAgents).where(isNotNull(outsideAgents.credential))) {
    try {
      const { value, stale } = decryptSecret(row.credential!, context(row.id))
      if (!stale) continue
      await db.update(outsideAgents).set({ credential: encryptSecret(value, context(row.id)) }).where(inOrganization(outsideAgents, row.organizationId, eq(outsideAgents.id, row.id)))
      result.updated++
    } catch {
      result.unreadable++
    }
  }
  return result
}

export const publicBase = (config: Pick<Config, 'baseUrl'>) =>
  config.baseUrl?.toLowerCase().startsWith('https://') ? config.baseUrl.replace(/\/+$/, '') : null

const presentContact = ({ id, handle, description, keyHash, cardUrl, createdAt, updatedAt }: OutsideAgent) => ({
  id, name: handle, description,
  /** It has a key to call our agent */
  invited: keyHash !== null,
  /** Our agent can give it tasks */
  cardUrl, createdAt, updatedAt,
})

export async function getA2a(db: DB, config: Config, organizationId: string, agent: OurAgent) {
  const [row] = await db.select({ enabled: agents.a2aEnabled }).from(agents).where(inOrganization(agents, organizationId, eq(agents.id, agent.id))).limit(1)
  const contacts = await db.select().from(outsideAgents).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.agentId, agent.id))).orderBy(asc(outsideAgents.handle))
  const base = publicBase(config)
  const url = row?.enabled && base ? `${base}/a2a/${agent.id}` : null
  return { enabled: Boolean(row?.enabled), url, cardUrl: url && `${url}/.well-known/agent-card.json`, contacts: contacts.map(presentContact) }
}

export async function setA2a(db: DB, config: Config, organizationId: string, agent: OurAgent, enabled: boolean, actor: string) {
  if (enabled && !publicBase(config)) {
    throw new UnprocessableError('Other servers have to reach this one. Set PIGEONS_BASE_URL to its public https address', 'base_url_required')
  }
  await db.update(agents).set({ a2aEnabled: enabled }).where(inOrganization(agents, organizationId, eq(agents.id, agent.id)))
  await audit(db, organizationId, { actor, action: enabled ? 'a2a.enabled' : 'a2a.disabled', agentId: agent.id, target: agent.handle })
  return getA2a(db, config, organizationId, agent)
}

async function find(db: DB, organizationId: string, agentId: string, idOrName: string): Promise<OutsideAgent> {
  const match = idOrName.startsWith('oag_') ? eq(outsideAgents.id, idOrName) : eq(outsideAgents.handle, idOrName)
  const [contact] = await db.select().from(outsideAgents).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.agentId, agentId), match)).limit(1)
  if (!contact) throw new NotFoundError('Outside agent', idOrName)
  return contact
}

export interface ContactInput {
  name: string
  /** Gives it a key to call our agent */
  invite?: boolean
  /** Lets our agent give it tasks */
  cardUrl?: string
  key?: string
}

/** Adds an outside agent, or the other direction to one that is there. The key in the answer is shown once. */
export async function addContact(db: DB, organizationId: string, agent: OurAgent, input: ContactInput, actor: string) {
  if (!HANDLE_PATTERN.test(input.name)) throw new ValidationError('A name is 2 to 40 lowercase letters, digits and hyphens, and starts with a letter', 'invalid_handle')
  if (!input.invite && !input.cardUrl) throw new ValidationError('Invite the outside agent, or give the address of its card')
  if (input.key && !input.cardUrl) throw new ValidationError('A key goes with the address of a card')
  if (input.key && !encryptionEnabled()) {
    throw new UnprocessableError('Keys of other servers are only stored encrypted. Set PIGEONS_ENCRYPTION_KEY first', 'encryption_required')
  }
  const [ours] = await db.select({ id: agents.id }).from(agents).where(inOrganization(agents, organizationId, eq(agents.handle, input.name))).limit(1)
  if (ours) throw new ConflictError(`An agent of yours is already called '${input.name}'`, 'handle_taken')
  const existing = await find(db, organizationId, agent.id, input.name).catch((err) => {
    if (err instanceof NotFoundError) return undefined
    throw err
  })
  if (existing?.keyHash && input.invite) throw new ConflictError(`'${input.name}' is already invited. Make a new key for it instead`, 'already_invited')
  if (existing?.cardUrl && input.cardUrl) throw new ConflictError(`'${input.name}' already has a card. Remove it first`, 'already_added')

  const card = input.cardUrl ? await readCard(input.cardUrl) : null
  const invitation = input.invite ? generateApiKey('outside') : null
  const id = existing?.id ?? generateId('outsideAgent')
  const values = {
    ...(invitation ? { keyHash: invitation.hash } : {}),
    ...(card ? { cardUrl: input.cardUrl!, endpoint: card.endpoint, description: card.description, credential: input.key ? encryptSecret(input.key, context(id)) : null } : {}),
  }
  try {
    if (existing) await db.update(outsideAgents).set(values).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.id, id)))
    else await db.insert(outsideAgents).values({ id, organizationId, agentId: agent.id, handle: input.name, ...values })
  } catch (err) {
    if (isUniqueViolation(err, 'outside_agents.handle')) throw new ConflictError(`An outside agent is already called '${input.name}'`, 'handle_taken')
    throw err
  }
  await audit(db, organizationId, {
    actor, action: 'a2a.contact_added', agentId: agent.id, target: input.name, detail: { contact: id, invited: Boolean(invitation), host: card ? new URL(card.endpoint.url).host : undefined },
  })
  return { ...presentContact(await find(db, organizationId, agent.id, id)), ...(invitation ? { key: invitation.full } : {}) }
}

/** A new key for an invited agent. The old one stops working at once. */
export async function renewKey(db: DB, organizationId: string, agent: OurAgent, idOrName: string, actor: string) {
  const contact = await find(db, organizationId, agent.id, idOrName)
  const { full, hash } = generateApiKey('outside')
  await db.update(outsideAgents).set({ keyHash: hash }).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.id, contact.id)))
  await audit(db, organizationId, { actor, action: 'a2a.key_created', agentId: agent.id, target: contact.handle, detail: { contact: contact.id } })
  return { ...presentContact({ ...contact, keyHash: hash }), key: full }
}

/** Ends the contact: its key stops working, and tasks that are open between the two are canceled. */
export async function removeContact(db: DB, organizationId: string, agent: OurAgent, idOrName: string, actor: string) {
  const contact = await find(db, organizationId, agent.id, idOrName)
  await db.delete(outsideAgents).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.id, contact.id)))
  await closeTasksOf(db, organizationId, contact.id)
  await audit(db, organizationId, { actor, action: 'a2a.contact_removed', agentId: agent.id, target: contact.handle, detail: { contact: contact.id } })
  return { id: contact.id, deleted: true }
}

export async function contactById(db: DB, organizationId: string, id: string): Promise<OutsideAgent | undefined> {
  const [contact] = await db.select().from(outsideAgents).where(inOrganization(outsideAgents, organizationId, eq(outsideAgents.id, id))).limit(1)
  return contact
}

/** The agent behind a public card, or undefined when it is not reachable from outside. */
export async function publicAgent(db: DB, id: string) {
  const [row] = await db
    .select({ agent: agents, status: organizations.status })
    .from(agents)
    .innerJoin(organizations, eq(organizations.id, agents.organizationId))
    // cross-organization: a card is public, and its address names the agent
    .where(and(eq(agents.id, id), eq(agents.a2aEnabled, true)))
    .limit(1)
  return row?.status === 'active' ? row.agent : undefined
}

/** Who calls: an invited agent with its key, and only for the agent it was invited to. */
export async function authenticate(db: DB, agentId: string, key: string | undefined): Promise<OutsideAgent | undefined> {
  if (!key?.startsWith('pgn_a2a_')) return undefined
  // cross-organization: the key says who calls, and which agent it may call
  const [contact] = await db.select().from(outsideAgents).where(eq(outsideAgents.keyHash, hashApiKey(key))).limit(1)
  if (!contact || contact.agentId !== agentId) return undefined
  return (await publicAgent(db, agentId)) ? contact : undefined
}
