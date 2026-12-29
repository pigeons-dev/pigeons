import { eq } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, apiKeys } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { getAgent } from './agent-service.js'
import { generateApiKey, hashApiKey } from '../utils/crypto.js'
import { generateId } from '../utils/id.js'
import { NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/**
 * Makes sure the Default organization has an API key to start with. With PIGEONS_API_KEY, that key is registered and nothing
 * is printed, so the key never appears in logs. Without it, a key is generated on the first start and returned
 * once for the caller to show.
 */
export async function ensureApiKey(
  db: DB,
  presetKey?: string,
): Promise<{ key: string; created: boolean }> {
  const organizationId = DEFAULT_ORGANIZATION_ID
  if (presetKey) {
    const hash = hashApiKey(presetKey)
    const [known] = await db.select({ id: apiKeys.id }).from(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.hash, hash))).limit(1)
    if (!known) {
      await db.insert(apiKeys).values({
        organizationId: organizationId,
        id: generateId('apiKey'),
        name: 'Environment API key',
        prefix: presetKey.slice(0, 12),
        hash,
        scopes: null,
      })
    }
    return { key: '', created: false }
  }

  const existing = await db.select().from(apiKeys).where(inOrganization(apiKeys, organizationId)).limit(1)
  if (existing.length > 0) {
    return { key: '', created: false }
  }

  const { full, prefix, hash } = generateApiKey()

  await db.insert(apiKeys).values({
    organizationId: organizationId,
    id: generateId('apiKey'),
    name: 'Default API Key',
    prefix,
    hash,
    scopes: null,
  })

  return { key: full, created: true }
}

export async function createApiKeyRecord(
  db: DB,
  organizationId: string,
  params: { name: string; scopes?: string[]; expiresAt?: string; agent?: string },
) {
  const agent = params.agent ? await getAgent(db, organizationId, params.agent) : null
  const kind = agent ? 'agent' : 'admin'
  const { full, prefix, hash } = generateApiKey(kind)
  const id = generateId('apiKey')
  const scopes = agent ? null : (params.scopes ?? null)

  await db.insert(apiKeys).values({
    id,
    organizationId,
    kind,
    agentId: agent?.id ?? null,
    name: params.name,
    prefix,
    hash,
    scopes,
    expiresAt: params.expiresAt ?? null,
  })

  return { id, key: full, prefix, name: params.name, kind, agentId: agent?.id ?? null, scopes }
}

export async function listApiKeys(db: DB, organizationId: string) {
  return db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      prefix: apiKeys.prefix,
      kind: apiKeys.kind,
      agentId: apiKeys.agentId,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .where(inOrganization(apiKeys, organizationId))
}

export async function revokeApiKey(db: DB, organizationId: string, id: string) {
  const [key] = await db.select().from(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.id, id))).limit(1)
  if (!key) throw new NotFoundError('API key', id)
  await db.delete(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.id, id)))
  return { id, deleted: true }
}
