import { createHash, randomBytes } from 'node:crypto'

// opk_<keyId>_<secret>: 8 random bytes in hex, then 32 in base64url.
const KEY = /^opk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/

/** A new key. Only `keyId` and `secretHash` may be stored. */
export function createKey(): { key: string; keyId: string; secretHash: Buffer } {
  const keyId = randomBytes(8).toString('hex')
  const secret = randomBytes(32)
  return { key: `opk_${keyId}_${secret.toString('base64url')}`, keyId, secretHash: hash(secret) }
}

/** What to look a presented key up by, or null if it is not shaped like a key. */
export function parseKey(key: string): { keyId: string; secretHash: Buffer } | null {
  const [, keyId, secret] = KEY.exec(key) ?? []
  if (!keyId || !secret) return null
  const bytes = Buffer.from(secret, 'base64url')
  // The last character has two bits to spare, so other spellings decode to the same bytes.
  if (bytes.toString('base64url') !== secret) return null
  return { keyId, secretHash: hash(bytes) }
}

// A fast hash is enough: the secret is 256 random bits, so it cannot be guessed from the hash.
function hash(secret: Buffer): Buffer {
  return createHash('sha256').update(secret).digest()
}
