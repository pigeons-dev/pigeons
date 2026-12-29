import { eq, ne } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, apiKeys } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { getAgent } from './agent-service.js'
import { generateApiKey, hashApiKey } from '../utils/crypto.js'
import { generateId } from '../utils/id.js'
import { NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/** The name of the key that is set with PIGEONS_API_KEY. The server manages it, and no other key gets this name */
export const ENVIRONMENT_KEY = 'Environment API key'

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
    // A key in the environment is replaced by changing it there, for example after it leaked. The one before must
    // then stop working, or changing it would protect nothing.
    const replaced = await db
      .delete(apiKeys)
      .where(inOrganization(apiKeys, organizationId, eq(apiKeys.name, ENVIRONMENT_KEY), ne(apiKeys.hash, hash)))
      .returning({ id: apiKeys.id })
    if (replaced.length > 0) console.log(`Removed ${replaced.length} earlier API key(s) from PIGEONS_API_KEY, which was changed`)
    const [known] = await db.select({ id: apiKeys.id }).from(apiKeys).where(inOrganization(apiKeys, organizationId, eq(apiKeys.hash, hash))).limit(1)
    if (!known) {
      await db.insert(apiKeys).values({
        organizationId: organizationId,
        id: generateId('apiKey'),
        name: ENVIRONMENT_KEY,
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
  params: { name: string; scopes?: string[]; expiresAt?: string; agent?: string; readOnly?: boolean },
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
    readOnly: params.readOnly ?? false,
    expiresAt: params.expiresAt ?? null,
  })

  return { id, key: full, prefix, name: params.name, kind, agentId: agent?.id ?? null, scopes, readOnly: params.readOnly ?? false }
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
      readOnly: apiKeys.readOnly,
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
