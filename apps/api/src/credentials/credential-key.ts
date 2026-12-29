import { randomBytes } from 'node:crypto'
import { createToken, hashToken } from '../auth/token.js'

// opk_<keyId>_<secret>: 8 random bytes in hex, then a token.
const KEY = /^opk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/

/** A new key. Only `keyId` and `secretHash` may be stored. */
export function createKey(): { key: string; keyId: string; secretHash: Buffer } {
  const keyId = randomBytes(8).toString('hex')
  const { token, hash } = createToken()
  return { key: `opk_${keyId}_${token}`, keyId, secretHash: hash }
}

/** What to look a presented key up by, or null if it is not shaped like a key. */
export function parseKey(key: string): { keyId: string; secretHash: Buffer } | null {
  const [, keyId, secret] = KEY.exec(key) ?? []
  if (!keyId || !secret) return null
  const secretHash = hashToken(secret)
  return secretHash && { keyId, secretHash }
}
