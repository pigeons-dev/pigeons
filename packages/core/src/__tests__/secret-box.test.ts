import { randomBytes } from 'node:crypto'
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema.js'
import {
  SecretDecryptionError,
  configureEncryption,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  parseEncryptionKey,
} from '../utils/secret-box.js'
import { createWebhook, encryptStoredWebhookSecrets } from '../services/webhook-service.js'
import type { DB } from '../db/index.js'

const newKey = () => randomBytes(32).toString('base64')
const keyA = newKey()
const keyB = newKey()

beforeEach(() => {
  configureEncryption({})
})

describe('encryption keys', () => {
  it('accepts 32 random bytes as base64 and nothing else', () => {
    expect(parseEncryptionKey(keyA)).toHaveLength(32)
    expect(parseEncryptionKey(randomBytes(32).toString('base64url'))).toHaveLength(32)
    expect(parseEncryptionKey(randomBytes(16).toString('base64'))).toBeNull()
    expect(parseEncryptionKey('not a key')).toBeNull()
  })
})

describe('encryptSecret and decryptSecret', () => {
  it('leaves secrets as they are without a key', () => {
    expect(encryptSecret('whsec_plain', 'webhook:whk_1')).toBe('whsec_plain')
    expect(decryptSecret('whsec_plain', 'webhook:whk_1')).toEqual({ value: 'whsec_plain', stale: false })
  })

  it('round-trips with a key, and never stores the plain text', () => {
    configureEncryption({ encryptionKey: keyA })
    const stored = encryptSecret('whsec_secret-value', 'webhook:whk_1')
    expect(isEncrypted(stored)).toBe(true)
    expect(stored).not.toContain('secret-value')
    expect(decryptSecret(stored, 'webhook:whk_1')).toEqual({ value: 'whsec_secret-value', stale: false })
    expect(encryptSecret('whsec_secret-value', 'webhook:whk_1')).not.toBe(stored)
  })

  it('does not decrypt on another row, with another key, or after tampering', () => {
    configureEncryption({ encryptionKey: keyA })
    const stored = encryptSecret('whsec_secret-value', 'webhook:whk_1')

    expect(() => decryptSecret(stored, 'webhook:whk_2')).toThrow(SecretDecryptionError)
    expect(() => decryptSecret(stored.slice(0, -4) + 'AAAA', 'webhook:whk_1')).toThrow(SecretDecryptionError)

    configureEncryption({ encryptionKey: keyB })
    expect(() => decryptSecret(stored, 'webhook:whk_1')).toThrow(SecretDecryptionError)
    configureEncryption({})
    expect(() => decryptSecret(stored, 'webhook:whk_1')).toThrow(SecretDecryptionError)
  })

  it('reads values encrypted with a previous key and marks them stale', () => {
    configureEncryption({ encryptionKey: keyA })
    const stored = encryptSecret('whsec_secret-value', 'webhook:whk_1')

    configureEncryption({ encryptionKey: keyB, previousEncryptionKeys: [keyA] })
    expect(decryptSecret(stored, 'webhook:whk_1')).toEqual({ value: 'whsec_secret-value', stale: true })
  })

  it('marks plain text as stale once a key is set', () => {
    configureEncryption({ encryptionKey: keyA })
    expect(decryptSecret('whsec_plain', 'webhook:whk_1')).toEqual({ value: 'whsec_plain', stale: true })
  })
})

describe('webhook secrets in the database', () => {
  let db: DB

  beforeAll(async () => {
    db = drizzle(createClient({ url: ':memory:' }), { schema })
    await migrate(db, { migrationsFolder: 'drizzle' })
  })

  async function storedSecret(id: string) {
    const [row] = await db.select().from(schema.webhooks).where(eq(schema.webhooks.id, id))
    return row.secret
  }

  it('stores a new webhook secret encrypted and returns it once in plain text', async () => {
    configureEncryption({ encryptionKey: keyA })
    const webhook = await createWebhook(db, 'org_default', { url: 'https://example.com/a', events: ['email.sent'] })

    expect(webhook.secret).toMatch(/^whsec_/)
    const stored = await storedSecret(webhook.id)
    expect(isEncrypted(stored)).toBe(true)
    expect(decryptSecret(stored, `webhook:${webhook.id}`).value).toBe(webhook.secret)
  })

  it('encrypts existing plain-text secrets at startup, and re-encrypts after a key change', async () => {
    const plain = await createWebhook(db, 'org_default', { url: 'https://example.com/b', events: ['email.sent'] })
    expect(await storedSecret(plain.id)).toBe(plain.secret)

    configureEncryption({ encryptionKey: keyA })
    const first = await encryptStoredWebhookSecrets(db)
    expect(first.updated).toBeGreaterThanOrEqual(1)
    expect(first.unreadable).toBe(0)
    const underA = await storedSecret(plain.id)
    expect(isEncrypted(underA)).toBe(true)
    expect((await encryptStoredWebhookSecrets(db)).updated).toBe(0)

    configureEncryption({ encryptionKey: keyB, previousEncryptionKeys: [keyA] })
    expect((await encryptStoredWebhookSecrets(db)).unreadable).toBe(0)
    configureEncryption({ encryptionKey: keyB })
    expect(decryptSecret(await storedSecret(plain.id), `webhook:${plain.id}`)).toEqual({ value: plain.secret, stale: false })
  })

  it('reports secrets it cannot read instead of overwriting them', async () => {
    configureEncryption({ encryptionKey: keyA })
    const webhook = await createWebhook(db, 'org_default', { url: 'https://example.com/c', events: ['email.sent'] })
    const before = await storedSecret(webhook.id)

    configureEncryption({ encryptionKey: newKey() })
    const result = await encryptStoredWebhookSecrets(db)
    expect(result.unreadable).toBeGreaterThanOrEqual(1)
    expect(await storedSecret(webhook.id)).toBe(before)
  })
})
