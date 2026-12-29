import { expect, test } from 'vitest'
import { createKey, parseKey } from '../../src/credentials/credential-key.js'

test('creates a key that parses back to the same ID and hash', () => {
  const { key, keyId, secretHash } = createKey()
  expect(key).toMatch(/^opk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/)
  expect(parseKey(key)).toEqual({ keyId, secretHash })
  expect(secretHash).toHaveLength(32)
})

test('refuses another spelling of the same secret', () => {
  // The last of 43 characters holds only 4 bits, so "A" and "B" there decode to the same bytes.
  const start = `opk_0123456789abcdef_${'a'.repeat(42)}`
  expect(parseKey(`${start}A`)).not.toBeNull()
  expect(parseKey(`${start}B`)).toBeNull()
})

test.each(['', 'opk_', 'opk_0123456789abcdef_short', ` ${createKey().key}`, `${createKey().key}x`])(
  'refuses %j',
  (key) => expect(parseKey(key)).toBeNull(),
)
