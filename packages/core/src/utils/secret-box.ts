import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// Encryption at rest for secrets the server must be able to read back, such as webhook signing secrets.
// (API keys are different: they are only ever compared, so they are stored as hashes.)
//
// With PIGEONS_ENCRYPTION_KEY set, values are stored as `enc:v1:<base64 of iv, auth tag, ciphertext>` using
// AES-256-GCM. Without a key they are stored as they are, which is how every version before 0.1.6 worked.

const PREFIX = 'enc:v1:'
const IV_BYTES = 12
const TAG_BYTES = 16

let currentKey: Buffer | null = null
let previousKeys: Buffer[] = []

export class SecretDecryptionError extends Error {
  constructor() {
    super('A stored secret could not be decrypted. Check PIGEONS_ENCRYPTION_KEY and PIGEONS_PREVIOUS_ENCRYPTION_KEYS.')
  }
}

/** Reads a key: 32 random bytes as base64 (`openssl rand -base64 32`). Returns null when it is not one. */
export function parseEncryptionKey(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null
  const key = Buffer.from(value, 'base64')
  return key.length === 32 ? key : null
}

/** Sets the keys in use. `previous` keys can still decrypt, so a key can be replaced without losing secrets. */
export function configureEncryption(opts: { encryptionKey?: string; previousEncryptionKeys?: string[] }) {
  currentKey = opts.encryptionKey ? parseEncryptionKey(opts.encryptionKey) : null
  previousKeys = (opts.previousEncryptionKeys ?? [])
    .map(parseEncryptionKey)
    .filter((key): key is Buffer => key !== null)
}

export function encryptionEnabled(): boolean {
  return currentKey !== null
}

export function isEncrypted(stored: string): boolean {
  return stored.startsWith(PREFIX)
}

/**
 * Encrypts a secret for storage. `context` names the row it belongs to (for example `webhook:whk_...`) and is
 * authenticated with it, so an encrypted value copied onto another row does not decrypt there.
 */
export function encryptSecret(plaintext: string, context: string): string {
  if (!currentKey) return plaintext
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', currentKey, iv)
  cipher.setAAD(Buffer.from(context))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
}

function tryDecrypt(key: Buffer, payload: Buffer, context: string): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, IV_BYTES))
    decipher.setAAD(Buffer.from(context))
    decipher.setAuthTag(payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
    return Buffer.concat([decipher.update(payload.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/**
 * Reads a stored secret. `stale` is true when it should be stored again: it is still in plain text although a
 * key is set, or it was encrypted with a previous key.
 */
export function decryptSecret(stored: string, context: string): { value: string; stale: boolean } {
  if (!isEncrypted(stored)) return { value: stored, stale: currentKey !== null }

  const payload = Buffer.from(stored.slice(PREFIX.length), 'base64')
  if (payload.length < IV_BYTES + TAG_BYTES) throw new SecretDecryptionError()

  if (currentKey) {
    const value = tryDecrypt(currentKey, payload, context)
    if (value !== null) return { value, stale: false }
  }
  for (const key of previousKeys) {
    const value = tryDecrypt(key, payload, context)
    if (value !== null) return { value, stale: currentKey !== null }
  }
  throw new SecretDecryptionError()
}
