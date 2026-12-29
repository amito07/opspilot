import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { createToken, hashToken } from '../../src/auth/token.js'

test('creates a different token of 256 bits each time, with its hash', () => {
  const { token, hash } = createToken()
  const bytes = Buffer.from(token, 'base64url')
  expect(bytes).toHaveLength(32)
  expect(hash).toEqual(createHash('sha256').update(bytes).digest())
  expect(hashToken(token)).toEqual(hash)
  expect(createToken().token).not.toBe(token)
})

test.each([
  ['nothing', ''],
  ['one character less', 'A'.repeat(42)],
  ['one character more', 'A'.repeat(44)],
  ['a character outside the alphabet', `${'A'.repeat(42)}+`],
  ['a line break at the end', `${'A'.repeat(43)}\n`],
  ['another spelling of the same bytes', `${'A'.repeat(42)}B`],
])('refuses %s', (_, token) => {
  expect(hashToken(token)).toBeNull()
})
