import { eq } from 'drizzle-orm'
import { apiKeys } from '../db/schema.js'
import { generateApiKey, hashApiKey } from '../utils/crypto.js'
import { generateId } from '../utils/id.js'
import { NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/**
 * Makes sure the server has an API key to start with. With PIGEONS_API_KEY, that key is registered and nothing
 * is printed, so the key never appears in logs. Without it, a key is generated on the first start and returned
 * once for the caller to show.
 */
export async function ensureApiKey(
  db: DB,
  presetKey?: string,
): Promise<{ key: string; created: boolean }> {
  if (presetKey) {
    const hash = hashApiKey(presetKey)
    const [known] = await db.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.hash, hash)).limit(1)
    if (!known) {
      await db.insert(apiKeys).values({
        id: generateId('apiKey'),
        name: 'Environment API key',
        prefix: presetKey.slice(0, 12),
        hash,
        scopes: null,
      })
    }
    return { key: '', created: false }
  }

  const existing = await db.select().from(apiKeys).limit(1)
  if (existing.length > 0) {
    return { key: '', created: false }
  }

  const { full, prefix, hash } = generateApiKey()

  await db.insert(apiKeys).values({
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
  params: { name: string; scopes?: string[]; expiresAt?: string },
) {
  const { full, prefix, hash } = generateApiKey()
  const id = generateId('apiKey')

  await db.insert(apiKeys).values({
    id,
    name: params.name,
    prefix,
    hash,
    scopes: params.scopes ?? null,
    expiresAt: params.expiresAt ?? null,
  })

  return { id, key: full, prefix, name: params.name, scopes: params.scopes ?? null }
}

export async function listApiKeys(db: DB) {
  return db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      prefix: apiKeys.prefix,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
}

export async function revokeApiKey(db: DB, id: string) {
  const [key] = await db.select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1)
  if (!key) throw new NotFoundError('API key', id)
  await db.delete(apiKeys).where(eq(apiKeys.id, id))
  return { id, deleted: true }
}
