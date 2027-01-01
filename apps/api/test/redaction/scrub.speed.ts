import { expect, test } from 'vitest'
import { scrub } from '../../src/redaction/scrub.js'
import { fastestRun } from './fastest-run.js'

test('stays fast on hostile input', () => {
  for (const piece of ['a', 'select ', 'eyJ', 'password', '1 ', 'x.', '/', '-----BEGIN PRIVATE KEY', 'http://']) {
    const text = piece.repeat(Math.floor(16_000 / piece.length))
    expect(64 * fastestRun(() => scrub(text)), piece).toBeLessThan(1000) // about one full request
  }
})

test.each([
  ['password="', '\\'],
  ['password=[', '"'],
  ['', '\\"@.'],
  ['', 'token_'],
  ['', '.x-api-key'],
  ['', ' - /u:p@tcp('],
  ['', '<update12345678Bearer null'],
  ['redis://', '4111 1111 1111 1111@'],
  ['https://', "?a='"],
  ['cookie: ', 'a=b;'],
  ['insert ', '/* '],
  ['a@', 'b.'],
  ['', 'cookie:[a= '],
  ['', '{cookie: (1[=4111 '],
])('stays fast on %j followed by many %j', (start, piece) => {
  const text = (start + piece.repeat(16_000)).slice(0, 16_000)
  expect(64 * fastestRun(() => scrub(text))).toBeLessThan(1000)
})

test.each(['cookie:[a= ', '{cookie: (1[=4111 ', 'authorization: (a ', 'password=[', 'select a, ', 'delete from a '])(
  'takes time in proportion to the length of many %j',
  (piece) => {
    const fastest = (length: number) => {
      const text = piece.repeat(length).slice(0, length)
      return fastestRun(() => scrub(text), 15)
    }
    // Four times the length takes 4 times as long when linear, and 16 times when quadratic.
    expect(fastest(64_000)).toBeLessThan(fastest(16_000) * 8 + 30)
  },
)

test.each([
  ['', 'update '],
  ['update ', '\u00a0'],
  ['merge into ', '\u3000'],
  ['', 'authorization=&'],
  ['', 'authorization:a&b='],
  ['', 'cookie:a`:`'],
])('is fast for %j followed by many %j', (start, piece) => {
  const text = (start + piece.repeat(16_000)).slice(0, 16_000)
  expect(64 * fastestRun(() => scrub(text))).toBeLessThan(1000)
})
