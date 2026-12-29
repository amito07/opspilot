import { argon2Sync } from 'node:crypto'
import { expect, test } from 'vitest'
import { hashPassword, readPassword, UNKNOWN_PASSWORD_HASH, verifyPassword } from '../../src/auth/password.js'

const PASSWORD = 'correct horse battery'
const STORED = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/

test('accepts the right password and refuses any other', async () => {
  const stored = await hashPassword(PASSWORD)
  expect(stored).toMatch(STORED)
  expect(await verifyPassword(PASSWORD, stored)).toBe(true)
  for (const other of ['', `${PASSWORD} `, PASSWORD.toUpperCase()]) {
    expect(await verifyPassword(other, stored)).toBe(false)
  }
})

test('accepts a password however its letters are encoded', async () => {
  // Keyboards and systems differ: one letter can be one character, or a base letter with marks.
  for (const typed of ['cr\u00e8me br\u00fbl\u00e9e', '\ud55c'.repeat(128)]) {
    const [composed, decomposed] = [typed.normalize('NFC'), typed.normalize('NFD')]
    expect(composed).not.toBe(decomposed)
    expect(await verifyPassword(decomposed, await hashPassword(composed))).toBe(true)
    expect(await verifyPassword(composed, await hashPassword(decomposed))).toBe(true)
    expect(() => readPassword(decomposed)).not.toThrow()
  }
  // 11 letters, although they take 22 characters when decomposed.
  expect(() => readPassword('\u00e9'.repeat(11).normalize('NFD'))).toThrow()
})

test('gives two different hashes for the same password', async () => {
  expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD))
})

test('refuses 11 and 129 characters, and accepts 12 and 128', () => {
  // The second character takes two UTF-16 units, but it is one character to the person who types it.
  for (const character of ['x', '😀']) {
    for (const length of [12, 128]) expect(readPassword(character.repeat(length))).toBe(character.repeat(length))
    for (const length of [11, 129]) expect(() => readPassword(character.repeat(length))).toThrow()
  }
})

test.each([undefined, null, 123456789012, ['correct horse battery'], `${PASSWORD}\ud800`])(
  'refuses a password that is not proper text (%#)',
  (value) => {
    const message = 'password must have 12 to 128 characters'
    const error = { code: 'invalid_request', message, details: { field: 'password' } }
    expect(() => readPassword(value)).toThrow(expect.objectContaining({ response: { error } }))
  },
)

test('verifies a hash made with other cost settings', async () => {
  const nonce = Buffer.alloc(24, 7)
  const hash = argon2Sync('argon2id', { message: PASSWORD, nonce, parallelism: 2, tagLength: 16, memory: 64, passes: 3 })
  const encode = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '')
  const stored = `$argon2id$v=19$m=64,t=3,p=2$${encode(nonce)}$${encode(hash)}`
  expect(await verifyPassword(PASSWORD, stored)).toBe(true)
  expect(await verifyPassword(`${PASSWORD}!`, stored)).toBe(false)
})

test('does not repeat a stored value that it cannot read', async () => {
  await expect(verifyPassword(PASSWORD, 'planted-hash')).rejects.toThrow(/^The stored password hash is not valid$/)
})

test('the hash for an unknown account costs as much as a real one', async () => {
  expect(UNKNOWN_PASSWORD_HASH).toMatch(STORED)
  expect(await verifyPassword('', UNKNOWN_PASSWORD_HASH)).toBe(false)
})
