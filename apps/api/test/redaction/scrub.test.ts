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
  'Authorization: SSWS 00planted',
  'Authorization: Splunk 8a7b6c5d-planted',
  'Authorization: Bot MTk4planted.Cl2F',
  'Authorization: GenieKey planted-1',
  'Authorization: SharedKey acct:planted=',
  'Authorization: Bearer "planted"',
  'Authorization: Custom id="a b", mac="planted"',
  'headers={Authorization=SSWS 00planted, Accept=*/*}',
  // Passwords in camelCase names
  '{"smtpPass":"planted"}',
  'userPass: planted',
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
  "select distinct name from users where name = 'planted'",
  "select top 5 u.name from users u where name = 'planted'",
  "select count(*) as total from users where name = 'planted'",
  "Select id as key from users where name = 'planted'",
  String.raw`{"query":"select \"name\" from \"users\" where \"name\" = 'planted'"}`,
  "SELECT CASE WHEN name = 'planted' THEN 1 END FROM users",
  "update only app.users as u set name = 'planted'",
  'update "app"."users" set "name" = \'planted\'',
  String.raw`{"query":"update users\nset name='planted'"}`,
  "insert ignore into users (name) values ('planted')",
  "insert or replace into users values ('planted')",
  "INSERT/* x */INTO `users` SET name = 'planted'",
  "insert into users select 'planted'",
  "delete from app.users u where u.name = 'planted'",
  "delete from users using teams where name = 'planted'",
]

test.each(SHAPES)('removes the secret from %j', (text) => expect(scrub(text)).not.toContain('planted'))

test('removes every secret when two shapes share one text', () => {
  for (const first of SHAPES) {
    if (first.includes('cut off')) continue // its open quote may end inside the second text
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
  'set cookie : , then retry',
  'trace 0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f',
  'ts=1767000000123456785',
  'bypass: true, compass=north',
  'MountVolume.SetUp failed for volume "x" : secret "payments-db" not found',
  `couldn't find key DB_URL in Secret "prod/payments-db"`,
  'Error: failed to update order 42: connect ETIMEDOUT 10.0.0.5:5432\n    at Map.set (/app/cache.js:10:5)\n    at OrderService.save (/app/orders.js:20:3)',
  'Deployment update started: image set to v2.3.1, rollout failed on pod api-7f9',
  'update-service: replica set scaled to 0',
  'Error: could not select a healthy backend\nCaused by: ECONNRESET from 10.0.0.7:8080',
  'please select a plan from the list',
  'please select one. The answer from the server was empty',
  'failed to insert into queue: full',
  'create user failed: 409 conflict',
  'create database connection failed: ECONNREFUSED 10.0.0.1:5432',
  'drop database connection: idle timeout',
  'Upload rejected, select a .csv file from your computer. Request 42 failed with status 422',
  'Please select a .pem file from the list to continue',
  'Could not select the .env file from /app',
  'Unsupported runtime: select one .NET version from 6, 7 or 8',
  'Failed to update app .env set PORT = 3',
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
  ['', 'cookie:[a= '],
  ['', '{cookie: (1[=4111 '],
])('stays fast on %j followed by many %j', (start, piece) => {
  const text = (start + piece.repeat(16_000)).slice(0, 16_000)
  const started = performance.now()
  for (let i = 0; i < 64; i++) scrub(text)
  expect(performance.now() - started).toBeLessThan(1000)
})

test.each(['cookie:[a= ', '{cookie: (1[=4111 ', 'authorization: (a ', 'password=[', 'select a, ', 'delete from a '])(
  'takes time in proportion to the length of many %j',
  (piece) => {
    const fastest = (length: number) => {
      const text = piece.repeat(length).slice(0, length)
      const times = Array.from({ length: 15 }, () => {
        const started = performance.now()
        scrub(text)
        return performance.now() - started
      })
      return Math.min(...times)
    }
    // Four times the length takes 4 times as long when linear, and 16 times when quadratic.
    expect(fastest(64_000)).toBeLessThan(fastest(16_000) * 8 + 30)
  },
)

test('reaches a stable result however deep a text is nested', () => {
  const nestings = [
    `pass${String.raw`\u001b[`.repeat(7)}${'0m'.repeat(7)}word=hunter2`,
    `pass${String.raw`\u001b[`.repeat(500)}${'0m'.repeat(500)}word=hunter2`,
    String.raw`${'?'.repeat(50)}a\b=x`,
    `Bearer ${'+'.repeat(50)}hunter2`,
    `${'delete from "'.repeat(20)}insert into a values (hunter2)`,
    String.raw`${'?a'.repeat(50)}\b=x`,
  ]
  for (const text of nestings) {
    expect(scrub(scrub(text))).toBe(scrub(text))
    expect(scrub(text)).not.toContain('hunter2')
  }
  expect(scrub(nestings[0] ?? '')).toBe('password=[redacted:secret]')
  expect(scrub(nestings[1] ?? '')).toBe('password=[redacted:secret]')
})

test('keeps nested JSON valid after authorization parameters', () => {
  expect(scrub(String.raw`{\"m\":\"Authorization: Token a=x\",\"x\":1}`)).toBe(
    String.raw`{\"m\":\"Authorization: [redacted:authorization]\",\"x\":1}`,
  )
})

test('turns unusual spaces into plain ones', () => {
  expect(scrub('a\u00a0b\u3000c\u2003d\u2028e\u2029f\tg\nh')).toBe('a b c d e f\tg\nh')
  expect(scrub('login\u2003--password\u00a0hunter2')).toBe('login --password [redacted:secret]')
})

test.each([
  `password${' '.repeat(100)}=${' '.repeat(100)}hunter2`,
  `password_${'a'.repeat(200)}=hunter2`,
  `/search?${'a'.repeat(300)}=hunter2`,
  `<password hint="${'a'.repeat(500)}">hunter2</password>`,
  `insert into ${'a'.repeat(300)} values ('hunter2')`,
  `insert into /* ${'a'.repeat(300)} */ users values ('hunter2')`,
  `pass\u001b[${'0;'.repeat(50)}mword=hunter2`,
  `AKIA${'ABCDEFGH12345678'.repeat(3)}hunter2`.replace('hunter2', ' '),
])('has no length limit that a secret could hide behind: %#', (text) => {
  const scrubbed = scrub(text)
  expect(scrubbed).not.toContain('hunter2')
  expect(scrubbed).not.toContain('12345678')
})

test.each([
  ['', 'update '],
  ['update ', '\u00a0'],
  ['merge into ', '\u3000'],
  ['', 'authorization=&'],
  ['', 'authorization:a&b='],
  ['', 'cookie:a`:`'],
])('is fast for %j followed by many %j', (start, piece) => {
  const text = (start + piece.repeat(16_000)).slice(0, 16_000)
  const started = performance.now()
  for (let i = 0; i < 64; i++) scrub(text)
  expect(performance.now() - started).toBeLessThan(1000)
})

test.each([
  String.raw`{"error":"bad header Cookie: sid\u003dhunter2"}`,
  String.raw`cookie=abc\hunter2`,
  String.raw`Cookie: sid=abc\u0026hunter2`,
  String.raw`Cookie: a=b; sid=abc\u0026hunter2`,
  'JWT-signing key: hunter2',
  'token-signing key=hunter2',
  'secret_access key=hunter2',
  'aws-secret-access key: hunter2',
  'password-encryption key: hunter2',
  'client_secret-encryption key=hunter2',
  'session_id.api key=hunter2',
  'Cookie: Bearer hunter2',
  'Cookie: Digest a="b", c=hunter2',
  'Authorization: a&b=hunter2 c',
  `insert into "users"values ('hunter2')`,
  `update "users"set name = 'hunter2'`,
  `delete from [users]where name = 'hunter2'`,
  'Cookie: a="hunter2"; b=1',
  'Cookie: a="b"; c=hunter2',
  '--session_id "session_id": hunter2',
  'pass\u000bword=hunter2',
  'opk_abcd\u000cefghhunter2',
])('removes the secret behind an unusual name or character in %j', (text) =>
  expect(scrub(text)).not.toContain('hunter2'),
)

test('finds an email address that holds a control character', () =>
  expect(scrub('user@exa\u000bmple.com')).toBe('[redacted:email]'))

test('ends a cookie at an escaped closing quote', () => {
  expect(scrub(String.raw`{\"m\":\"Cookie: a=b\",\"x\":1}`)).toBe(
    String.raw`{\"m\":\"Cookie: [redacted:authorization]\",\"x\":1}`,
  )
})

test.each([
  [
    'error running "docker login --password hunter2": unauthorized',
    'error running "docker login --password [redacted:secret]": unauthorized',
  ],
  [
    'failed to run "mysql --password hunter2": "Error: cannot connect to 10.0.0.1"',
    'failed to run "mysql --password [redacted:secret]": "Error: cannot connect to 10.0.0.1"',
  ],
  [
    'error running "docker login --password hunter2": exit status 1',
    'error running "docker login --password [redacted:secret]": exit status 1',
  ],
  [
    String.raw`{"level":"error","msg":"run \"vault login --token hunter2\": timeout","code":2}`,
    String.raw`{"level":"error","msg":"run \"vault login --token [redacted:secret]\": timeout","code":2}`,
  ],
  [
    'cmd "x --token abc": {"code":125,"reason":"no route to host"} attempts=3',
    'cmd "x --token [redacted:secret]": {"code":125,"reason":"no route to host"} attempts=3',
  ],
])('keeps the error after a quoted command in %j', (text, expected) => expect(scrub(text)).toBe(expected))

test.each([
  ['node server.js --jwt-secret', 'keyboardcat'],
  ['--oauth-token-secret', 'key-3ax6xnjp29jd6fds4gc373'],
  ['--access-token-secret', 'Key9f8a7'],
  ['--token-auth', 'key-3ax6xn'],
  ['--client-secret', 'keyboardcat'],
])('removes a value that starts with "key" after %j', (flag, value) =>
  expect(scrub(`${flag} ${value}`)).toBe(`${flag} [redacted:secret]`),
)
