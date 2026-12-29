import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'

/** A new key. The prefix only tells people what a key is for; what it may do comes from its database row. */
export function generateApiKey(kind: 'admin' | 'agent' | 'outside' = 'admin'): { full: string; prefix: string; hash: string } {
  const bytes = randomBytes(32)
  const key = bytes.toString('base64url')
  const full = `${{ admin: 'pgn_', agent: 'pgn_agt_', outside: 'pgn_a2a_' }[kind]}${key}`
  const prefix = full.slice(0, 12)
  const hash = hashApiKey(full)
  return { full, prefix, hash }
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** Compares two secrets without revealing through timing how much of them matches. */
export function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(a), digest(b))
}
