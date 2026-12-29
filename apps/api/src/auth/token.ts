import { createHash, randomBytes } from 'node:crypto'

const TOKEN = /^[A-Za-z0-9_-]{43}$/

/** A new secret of 256 random bits. Only `hash` may be stored. */
export function createToken(): { token: string; hash: Buffer } {
  const bytes = randomBytes(32)
  return { token: bytes.toString('base64url'), hash: hash(bytes) }
}

/** What to look a presented token up by, or null if it is not shaped like a token. */
export function hashToken(token: string): Buffer | null {
  if (!TOKEN.test(token)) return null
  const bytes = Buffer.from(token, 'base64url')
  // The last character has two bits to spare, so other spellings decode to the same bytes.
  if (bytes.toString('base64url') !== token) return null
  return hash(bytes)
}

// A fast hash is enough: the token is 256 random bits, so it cannot be guessed from the hash.
function hash(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest()
}
