import { expect, test } from 'vitest'
import { createKey, parseKey } from '../../src/credentials/credential-key.js'

test('creates a key that parses back to the same ID and hash', () => {
  const { key, keyId, secretHash } = createKey()
  expect(key).toMatch(/^opk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/)
  expect(parseKey(key)).toEqual({ keyId, secretHash })
  expect(secretHash).toHaveLength(32)
})

test.each(['', 'opk_', 'opk_0123456789abcdef_short', ` ${createKey().key}`, `${createKey().key}x`])(
  'refuses %j',
  (key) => expect(parseKey(key)).toBeNull(),
)
