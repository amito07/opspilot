import { expect, test } from 'vitest'
import { scrub } from '../../src/redaction/scrub.js'
import { PLANTED } from './planted-secrets.js'

test.each(PLANTED)('removes $name', ({ text, secret }) => {
  expect(text).toContain(secret)
  expect(scrub(`before ${text}`)).not.toContain(secret)
  expect(scrub(`before ${text}`)).toMatch(/^before /)
})

test.each(PLANTED)('scrubbing $name twice changes nothing more', ({ text }) =>
  expect(scrub(scrub(text))).toBe(scrub(text)))

test.each([
  'Unable to acquire database connection after 3000ms',
  'pool in use 98/100, waiting 41',
  'order 1234567890123 failed with status 503', // not a card number
  'token refresh failed: upstream timeout', // names a secret, but has none
  'Zahlung fehlgeschlagen: Zeitüberschreitung 💳',
])('keeps %j', (text) => expect(scrub(text)).toBe(text))

test('replaces IDs in URL paths', () => {
  expect(scrub('GET https://api.example.com/users/8412/orders/0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f?x=1')).toBe(
    'GET https://api.example.com/users/{id}/orders/{id}',
  )
})

test('returns text that Postgres can store', () => expect(scrub('a\u0000b\ud800c')).toBe('ab\ufffdc'))

test('stays fast on hostile input', () => {
  for (const piece of ['a', 'select ', 'eyJ', 'password', '1 ', 'x.', '/', '-----BEGIN PRIVATE KEY', 'http://']) {
    const text = piece.repeat(Math.floor(16_000 / piece.length))
    const started = performance.now()
    for (let i = 0; i < 64; i++) scrub(text) // about one full request
    expect(performance.now() - started, piece).toBeLessThan(1000)
  }
})

// Common log shapes. Each contains "planted" where the secret is.
const SHAPES = [
  // Quoting and escaping
  String.raw`{"password":"a\"planted b","status":500}`,
  String.raw`{"msg":"{\"password\":\"two planted words\",\"user\":\"bob\"}","status":500}`,
  `password="correct horse planted" user=bob`,
  `password='it's planted' user=bob`,
  `password:"cut off planted`,
  `"{""password"":""planted"",""status"":503}"`, // JSON in a CSV file
  `password: "cut off, then {"password":"planted b"}`,
  // Names and separators
  'PASSWORD   = planted',
  'password=\u00a0planted',
  'password=ab,planted;c user=bob',
  'Server=db;User Id=sa;Password=planted;Timeout=3',
  '{"user"=>{"password"=>"planted"}}',
  "credentials: { user: 'x', nested: { a: 1 }, pass: 'planted' }",
  'mysql --user root --password planted app',
  'login with password "planted"',
  '<ns:Password type="text">two planted</ns:Password>',
  '\u001b[31mpassword\u001b[0m=planted',
  String.raw`\u001b[31mpassword\u001b[0m=planted`,
  // Header dumps
  "{ authorization: 'Bearer planted', 'x-api-key': 'planted', cookie: 'a=planted; b=planted' }",
  "rawHeaders: ['Authorization', 'Bearer planted', 'X-Api-Key', 'planted', 'Cookie', 'a=planted; b=planted']",
  'Host: x\nCookie: a=planted; b=planted\nAccept: */*',
  'AUTHORIZATION: bEaReR planted',
  'Authorization: Digest username="planted", response="planted"\nHost: x',
  // URLs
  'user=bob&password=planted&action=login',
  'user%5Bpassword%5D%3Dplanted',
  'https%3A%2F%2Fhost%2Freset%3Fcode%3Dplanted',
  String.raw`"url":"/reset?a=1\u0026code=planted"`,
  String.raw`"url":"https:\/\/host\/reset?code=planted"`,
  "/search?name=O'Brien,planted",
  'https://bob:pa/planted@host/a',
  'http://a.example,http://bob:planted@b.example',
  'mongodb+srv://a:p@planted/x@host/db',
  'root:planted@tcp(127.0.0.1:3306)/app',
  '{"path":"/reset/0123456789abcdefplanted"}',
  // Email addresses
  'planted%40example.com',
  String.raw`planted\u0040example.com`,
  'jürgen.planted@example.de',
  // SQL
  String.raw`{"query":"SELECT\n  id\nFROM users WHERE name = 'planted'"}`,
  "select+*+from+users+where+name='planted'",
  "SELECT set_config('app.user', 'planted')",
]

test.each(SHAPES)('removes the secret from %j', (text) => expect(scrub(text)).not.toContain('planted'))

test('removes every secret when two shapes share one text', () => {
  for (const first of SHAPES) {
    for (const second of SHAPES) {
      const text = `${first}\n${second}`
      const scrubbed = scrub(text)
      expect(scrubbed, text).not.toContain('planted')
      expect(scrub(scrubbed), text).toBe(scrubbed)
    }
  }
})

test('finds a card number between other numbers', () => {
  expect(scrub('50 4111 1111 1111 1111 12')).toBe('50 [redacted:card] 12')
})

test('removes a secret that only shows after another replacement', () => {
  const once = scrub('redis://app:4111 1111 1111 1111@cache')
  expect(once).toBe('redis://[redacted:credentials]@cache')
  expect(scrub(once)).toBe(once)
})

test('keeps what surrounds a secret', () => {
  expect(scrub('{"password":"a b","status":503}')).toBe('{"password":"[redacted:secret]","status":503}')
  expect(scrub('login password=x, user=bob')).toBe('login password=[redacted:secret], user=bob')
  expect(scrub('postgresql://app:x@db:5432/app timed out')).toBe(
    'postgresql://[redacted:credentials]@db:5432/app timed out',
  )
})

test.each([
  'at charge (/app/src/payment-service-v2.ts:10:3)',
  'at file:///app/node_modules/@nestjs/core/router-execution-context.js:46:28',
  'File "/usr/lib/python3.11/site-packages/foo.py", line 10',
  `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
  'prompt tokens: 512, max_tokens=4096, token_type=access',
  '{"token":null,"status":401}',
  'Basic authentication failed, bearer token missing',
  'connect ECONNREFUSED 10.0.0.1:5432 for redis://cache:6379',
  'took 0.30000000000000004 ms at 2026-12-29T10:11:12.123Z',
  '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16',
  'trace 0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f',
])('keeps %j for the investigation', (text) => expect(scrub(text)).toBe(text))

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
])('stays fast on %j followed by many %j', (start, piece) => {
  const text = (start + piece.repeat(16_000)).slice(0, 16_000)
  const started = performance.now()
  for (let i = 0; i < 64; i++) scrub(text)
  expect(performance.now() - started).toBeLessThan(1000)
})
