import { expect, test } from 'vitest'
import { scrubWritten } from '../../src/redaction/scrub.js'
import { PLANTED_IN_WRITTEN } from './planted-secrets.js'
import { LONG, SHAPES, UNUSUAL } from './shapes.js'

// Built from pieces so that secret scanners ignore this file.
const MIXED = 'a1B2c3D4e5F6' + 'g7H8i9J0k1L2'
const HASH = '3a51b73f0c9d4e8b' + 'a2c65d7e8f9012b3c4d5e6f7'
const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/'

test.each([
  'Ran UPDATE settings SET pool = 100 on production. Root cause: pool too small. Ada owns the follow-up.',
  "Ran 'SELECT pg_reload_conf()' on prod. Ada watches it.",
  "Ran 'DELETE FROM jobs WHERE id = 7;' on prod. Ada watches it.",
  String.raw`{"note":"Ran \u0027 SELECT pg_reload_conf()\u0027 on prod. Ada watches it."}`,
  'https://github.com/acme/app/pull/1234',
  `https://github.com/acme/app/commit/${HASH}`,
  'https://github.com/acme/app/issues/12#issuecomment-1234567890',
  'https://grafana.example.com/d/0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f/pool?from=2026-12-30T10:00:00Z&to=now',
  'https://wiki.example.com/2026-12-30-postmortem-payments',
  'https://localhost:3000/@acme/app?tab=logs',
  'https://acme.slack.com/archives/C024BE7LD/p1735552920123456',
  'https://logs.example.com/export/20261230T104200Z?until=20261230T114200Z',
  'https://host/a?status_code=500&error-code=E17&country_code=DE&my[error_code]=5&statusCode=500&error.code=5',
  'https://teams.microsoft.com/l/message/19:9be3a1f0c4d24e5f8a7b6c5d4e3f2a1b@thread.tacv2/1735552920123?groupId=1',
  'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0 and /l/chat/19%3Aabc%40thread.skype/0',
  "Ran 'SELECT count(*) FROM orders GROUP BY date' on prod. Ada watches it.",
  "Ran 'SELECT * FROM orders ORDER BY time' on prod. Ada watches it.",
  "Ran 'SELECT o.id FROM orders o JOIN events e' on prod. Ada watches it.",
  "SELECT * FROM orders was slow. The values' order changed. Ada checks.",
  "SELECT * FROM orders was slow, like in '99. Ada checks.",
  "SELECT * FROM orders was slow. 'twas the index. Ada checks.",
  "SELECT * FROM orders took 5'-10' today. Ada's on it.",
  "Fix: 'SELECT id FROM orders' is now 'SELECT id, total FROM orders'. Ada's team deploys it today.",
  "psql -c 'SELECT * FROM `orders`' on the replica took 5s. Ada watches it.",
  `psql -c 'SELECT * FROM "Orders"' on the replica took 5s. Ada watches it.`,
  "SELECT * FROM orders was slow, 'cause the index is gone. Ada adds it today.",
  "DELETE FROM jobs WHERE id = 5; the '90s config stays 'til Monday. Tell 'em. That's all.",
  "DELETE FROM jobs WHERE id = 5; the customers' data and this date's jobs are fine.",
  'See /runbooks/pool?step=3#raise-the-limit (or runbooks/1234).',
  'https://status.example.com/?monkey=1&statuscode=503&encode=x&signatures=2',
  "It didn't help, and that's why Ada's fix is next.",
  'select a plan from the list, then restart "payment-service"',
])('keeps %j', (text) => expect(scrubWritten(text)).toBe(text))

test.each([
  ['https://bob:hunter2@host/a?b=1#c', 'https://host/a?b=1#c'],
  ['https://bob:pa/hunter2@host/a', 'https://[redacted:credentials]@host/a'],
  ['https://bob:pa?hunter2@host/a', 'https://[redacted:credentials]@host/a'],
  ['https://bob:12?hunter2@host/a', 'https://[redacted:credentials]@host/a'],
  [String.raw`https:\/\/bob:hunter2@host\/a`, String.raw`https:\/\/host\/a`],
  ['https://a.example/login?next=https://bob:hunter2@host/b', 'https://a.example/login?next=https://host/b'],
  [
    'https://a.example/login?next=https%3A%2F%2Fbob%3Ahunter2%40host%2Fb',
    'https://a.example/login?next=https%3A%2F%2Fhost%2Fb',
  ],
  // Partly encoded, and encoded twice.
  ['https://a.example/login?next=https%3A//bob%3Ahunter2%40host/b', 'https://a.example/login?next=https%3A//host/b'],
  ['https://a.example/login?next=http%3A%2F%2Fbob:hunter2@host/x', 'https://a.example/login?next=http%3A%2F%2Fhost/x'],
  ['https://a.example/login?next=postgres%3A//app%3Ahunter2%40db/x', 'https://a.example/login?next=postgres%3A//db/x'],
  ['https://host/a?next=https%253A%252F%252Fbob%253Ahunter2%2540host', 'https://host/a?next=https%253A%252F%252Fhost'],
  [
    'https://a.example/x?next=https%3A%2F%2Fbob%3Ahun%2Fter2%40host%2Fb',
    'https://a.example/x?next=https%3A%2F%2F[redacted:credentials]@host%2Fb',
  ],
  // Not certain to be a password, so the link must not seem to lead somewhere else.
  ['https://host:8080?to=team@acme.example', 'https://[redacted:credentials]@acme.example'],
  ['https://host:8080#x@y', 'https://[redacted:credentials]@y'],
  ['http://localhost:${PORT}/users?email=ada@b.example', 'http://[redacted:credentials]@b.example'],
  ['https://host:$PORT/@acme/x', 'https://[redacted:credentials]@acme/x'],
  [
    'https://a.example/login?next=https://bob%3Ahunter2%40host/b',
    'https://a.example/login?next=https://[redacted:credentials]@host/b',
  ],
  // An encoded separator belongs to the password. Only one at the level of the link itself ends the host.
  ['curl https://elastic:%23hunter2@10.0.0.5:9200/_cat/indices', 'curl https://10.0.0.5:9200/_cat/indices'],
  ['https://bob:%3Fhunter2@host/a', 'https://host/a'],
  ['https://bob:%2Fhunter2@host/a', 'https://host/a'],
  ['https://bob:12%2Fhunter2@host/a', 'https://host/a'],
  ['https://bob:%24ecret%23x@host/a', 'https://host/a'],
  ['https://ACME%2Fbob:hunter2@host/a', 'https://host/a'],
  ['https://a.example/?u=https%3A%2F%2Fbob%3A%2523hunter2%40host', 'https://a.example/?u=https%3A%2F%2Fhost'],
  ["https://a.example/?u=https%3A%2F%2Fbob%3Ahun'ter2%40host", 'https://a.example/?u=https%3A%2F%2Fhost'],
  // The whole address of a webhook is a secret, whatever its parts look like.
  [`${WEBHOOK}${MIXED}`, 'https://hooks.slack.com/services/[redacted:token]'],
  [`hooks.slack.com/services/T000/B000/${MIXED}.`, 'hooks.slack.com/services/[redacted:token].'],
  [
    `https://acme.webhook.office.com/webhookb2/0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f@x/IncomingWebhook/${HASH}/1 broke`,
    'https://acme.webhook.office.com/webhookb2/[redacted:token] broke',
  ],
  ['https://discord.com/api/webhooks/1234/Ab-Cd_Ef', 'https://discord.com/api/webhooks/[redacted:token]'],
  ['https://discordapp.com/api/webhooks/1234/Ab-Cd_Ef', 'https://discordapp.com/api/webhooks/[redacted:token]'],
  ['(https://hooks.zapier.com/hooks/catch/123456/abcd12f/)', '(https://hooks.zapier.com/hooks/catch/[redacted:token])'],
  ['https://hooks.zapier.com/hooks/standard/123/abcd', 'https://hooks.zapier.com/hooks/standard/[redacted:token]'],
  ['https://hooks.slack-gov.com/services/T0/B0/abcd', 'https://hooks.slack-gov.com/services/[redacted:token]'],
  [
    `https://outlook.office.com/webhook/0193f0c2@x/IncomingWebhook/${HASH}/1`,
    'https://outlook.office.com/webhook/[redacted:token]',
  ],
  ['https://host/a?card=4111%201111%201111%201111&b=1', 'https://host/a?card=[redacted:card]&b=1'],
  ['https://host/a?card=4111+1111+1111+1111', 'https://host/a?card=[redacted:card]'],
  ['https://host/a?card=4111%2D1111%2D1111%2D1111', 'https://host/a?card=[redacted:card]'],
  ['https://host/a?x=1;sig=hunter2', 'https://host/a?x=1;sig=[redacted:secret]'],
  [`/hooks/${MIXED}/run`, '/hooks/[redacted:token]/run'],
  [`https://host/a?state=${MIXED}&b=1#${MIXED}`, 'https://host/a?state=[redacted:token]&b=1#[redacted:token]'],
  ['https://host/0123456789abcdeg', 'https://host/[redacted:token]'],
])('removes credentials and tokens from the link %j', (text, expected) => {
  expect(scrubWritten(text)).toBe(expected)
  expect(scrubWritten(expected)).toBe(expected)
})

test.each([
  ...['sig', 'signature', 'code', 'key', 'auth', 'ticket', 'CODE', 'X-Amz-Signature', 'x_signature'],
  ...['X-Amz-Credential', 'X-Amz-Security-Token', 'auth_code', 'authorization_code'],
  ...['verification_code', 'reset-code', 'oauth_verifier', 'sid', 'session', 'hmac', 'sign', 'pw', 'user[code]'],
  ...['authCode', 'resetCode', 'connect.sid', 'x_hmac', 'code[]', 'user%5Bcode%5D'],
  ...['token', 'access_token', 'password'],
])('removes the value of the parameter %s', (name) => {
  const removed = `${name}=[redacted:secret]`
  for (const place of ['https://host/a?b=1&', 'https://host/a#', '/reset?', 'reset?', 'see &amp;']) {
    expect(scrubWritten(`${place}${name}=${HASH}&to=now`)).toBe(`${place}${removed}&to=now`)
  }
  // What ends the sentence and not the link stays.
  expect(scrubWritten(`(https://host/a?${name === 'token' ? 'sig' : name}=ab12).`)).toContain('=[redacted:secret]')
})

test('removes any encoded password and keeps the host', () => {
  const characters = 'abcdefgXYZ0123456789!#$%&*+-/=?@^_:;,.~ \'"()[]{}<>|'
  let seed = 7
  const next = () => (seed = (seed * 48_271) % 2_147_483_647)
  for (const host of ['10.0.0.5:9200', 'elasticsearch:9200', 'host.example']) {
    for (let count = 0; count < 1000; count++) {
      const password = Array.from({ length: 14 }, () => characters[next() % characters.length]).join('')
      const link = (user: string) => `https://${user}${host}/a`
      let text = link(`bob:${encodeURIComponent(password)}@`)
      let expected = link('')
      // The link itself, then inside another one, then inside that one.
      for (let depth = 0; depth < 3; depth++) {
        expect(scrubWritten(text), text).toBe(expected)
        text = `https://a.example/?u=${encodeURIComponent(text)}`
        expected = `https://a.example/?u=${encodeURIComponent(expected)}`
      }
    }
  }
})

test('keeps the end of the sentence after a removed parameter', () =>
  expect(scrubWritten('Open (https://host/a?code=ab12), then <https://host/b?sig=ab12>.')).toBe(
    'Open (https://host/a?code=[redacted:secret]), then <https://host/b?sig=[redacted:secret]>.',
  ))

test.each([
  [
    "Ran UPDATE users SET name = 'Ada Smith' WHERE id = 7. That's done, and it didn't fail.",
    "Ran UPDATE users SET name = '[redacted:value]' WHERE id = 7. That's done, and it didn't fail.",
  ],
  [
    "insert into users (name, city) values ('O''Brien', 'Bob\\'s town', '')",
    "insert into users (name, city) values ('[redacted:value]', '[redacted:value]', '[redacted:value]')",
  ],
  [
    'SELECT "name" FROM "users" WHERE "name" = "Ada ""A"" Smith" OR a <>"Bob" OR b != "C" OR c<"D" OR d > "E"',
    'SELECT "name" FROM "users" WHERE "name" = "[redacted:value]" OR a <>"[redacted:value]" OR b != "[redacted:value]" OR c<"[redacted:value]" OR d > "[redacted:value]"',
  ],
  [
    "DELETE FROM users WHERE name = 'Ada Smith\nThen the pool recovered.",
    "DELETE FROM users WHERE name = '[redacted:value]\nThen the pool recovered.",
  ],
  [
    "DELETE FROM a WHERE b = 'Ada\nDELETE FROM a WHERE b = 'Bob\nDone.",
    "DELETE FROM a WHERE b = '[redacted:value]\nDELETE FROM a WHERE b = '[redacted:value]\nDone.",
  ],
  [
    "The word 'pool' stays. SELECT * FROM users WHERE name = 'Ada\nSmith' LIMIT 5; The \"pool\" was full.",
    "The word 'pool' stays. SELECT * FROM users WHERE name = '[redacted:value]' LIMIT 5; The \"pool\" was full.",
  ],
  // A value that ends in a backslash must not turn what follows inside out.
  [
    "DELETE FROM a WHERE dir = 'C:\\' AND name = 'Ada' AND b = 1",
    "DELETE FROM a WHERE dir = '[redacted:value]' AND b = 1",
  ],
  [
    "DELETE FROM a WHERE dir = 'C:\\' AND phone = '+49 123' AND b = 1",
    "DELETE FROM a WHERE dir = '[redacted:value]' AND b = 1",
  ],
  ["DELETE FROM a WHERE b = N'Ada' OR b = E'Bob'", "DELETE FROM a WHERE b = N'[redacted:value]' OR b = E'[redacted:value]'"],
  ["delete%20from%20a%20where%20b%3D'Ada'", "delete%20from%20a%20where%20b%3D'[redacted:value]'"],
  ['delete%20from%20a%20where%20b%3D%27Ada%27', 'delete%20from%20a%20where%20b%3D%27[redacted:value]%27'],
  [
    String.raw`{"query":"delete from a where b = \"Ada\" or b = \u0027Bob\u0027"}`,
    String.raw`{"query":"delete from a where b = \"[redacted:value]\" or b = \u0027[redacted:value]\u0027"}`,
  ],
  // A quote after ")" or ";" ends a quoted statement. The values inside it still go.
  [
    "Ran 'SELECT set_role(''ada'')' on prod. Ada watches it.",
    "Ran 'SELECT set_role(''[redacted:value]'')' on prod. Ada watches it.",
  ],
  [
    "Ran 'UPDATE a SET b = lower(''Ada''), c = ''Bob'';' on prod. Ada watches it.",
    "Ran 'UPDATE a SET b = lower(''[redacted:value]''), c = ''[redacted:value]'';' on prod. Ada watches it.",
  ],
  [
    "insert into a values (now(),'Ada'); insert into a values ('Bob');",
    "insert into a values (now(),'[redacted:value]'); insert into a values ('[redacted:value]');",
  ],
  // Without a space before the quote.
  [
    "SELECT * FROM t WHERE a LIKE'%Ada%' AND phone='+49 170 123' AND c='Cid'",
    "SELECT * FROM t WHERE a LIKE'[redacted:value]' AND phone='[redacted:value]' AND c='[redacted:value]'",
  ],
  [
    "SELECT * FROM t WHERE name ILIKE'%Ada Smith%' LIMIT 5",
    "SELECT * FROM t WHERE name ILIKE'[redacted:value]' LIMIT 5",
  ],
  [
    "SELECT * FROM t WHERE born = DATE'1990-01-01' OR n = _utf8'Ada' OR p IN('+49')",
    "SELECT * FROM t WHERE born = DATE'[redacted:value]' OR n = _utf8'[redacted:value]' OR p IN('[redacted:value]')",
  ],
  // Safe, not tidy: a quote before a letter could be an apostrophe.
  ["SELECT CASE WHEN a=1 THEN'Ada'ELSE'Bob'END FROM t", "SELECT CASE WHEN a=1 THEN'[redacted:value]"],
  // SQL inside a string of SQL
  [
    "EXECUTE 'SELECT * FROM t WHERE phone = ''+49 170 1234567'' AND x = 1' was slow. Ada's on it.",
    "EXECUTE 'SELECT * FROM t WHERE phone = ''[redacted:value]'' AND x = 1' was slow. Ada's on it.",
  ],
  [
    `Ran 'UPDATE settings SET mode = "fast"' on prod. Ada watches it.`,
    `Ran 'UPDATE settings SET mode = "[redacted:value]"' on prod. Ada watches it.`,
  ],
  // An apostrophe must not turn the values after it inside out.
  [
    "DELETE FROM t WHERE x = 1 -- the '90s\nAND phone = '+49 170' AND a = '%Ada%'",
    "DELETE FROM t WHERE x = 1 -- the '[redacted:value]' AND a = '[redacted:value]'",
  ],
  [
    "Ran 'SELECT * FROM t WHERE x = 1 -- users' table\nAND phone = '+49 170' LIMIT 5",
    "Ran 'SELECT * FROM t WHERE x = 1 -- users' table\nAND phone = '[redacted:value]' LIMIT 5",
  ],
  // A value that ends with a keyword or a comma must not turn the next one inside out.
  [
    "SELECT * FROM t WHERE a = 'this or'||'that, ' AND b > interval '(5 min)' AND c ~* 'x=' AND d ~* '@y'",
    "SELECT * FROM t WHERE a = '[redacted:value]'||'[redacted:value]' AND b > interval '[redacted:value]' AND c ~* '[redacted:value]' AND d ~* '[redacted:value]'",
  ],
  [
    "SELECT * FROM t WHERE op = '=' AND phone = '+49 170' LIMIT 5",
    "SELECT * FROM t WHERE op = '[redacted:value]' AND phone = '[redacted:value]' LIMIT 5",
  ],
  // Three quotes in a row: the third ends the string around the value.
  [
    "EXECUTE 'UPDATE t SET a = ''O''''Brien'' WHERE b = ''+49 170''' fails. Ada's on it.",
    "EXECUTE 'UPDATE t SET a = ''[redacted:value]'' WHERE b = ''[redacted:value]''' fails. Ada's on it.",
  ],
  [
    `mysql -e "SELECT * FROM t WHERE city LIKE \\"%Berlin%\\"" shop`,
    `mysql -e "SELECT * FROM t WHERE city LIKE \\"[redacted:value]\\"" shop`,
  ],
  [
    "knex.raw('SELECT * FROM t WHERE a = ?', ['+49 170'])",
    "knex.raw('SELECT * FROM t WHERE a = ?', ['[redacted:value]'])",
  ],
  [
    `bash -c 'psql -c "SELECT * FROM t WHERE a = '"'"'Ada Smith'"'"'"'`,
    `bash -c 'psql -c "SELECT * FROM t WHERE a = '[redacted:value]'"'[redacted:value]'"'"'"'`,
  ],
  [
    `{"query":"UPDATE t SET a='+49 170' WHERE b=''","user":"o'neil"}`,
    `{"query":"UPDATE t SET a='[redacted:value]' WHERE b='[redacted:value]'","user":"o'neil"}`,
  ],
  // Each statement in quotes has its own end.
  [
    "Ran 'SELECT id FROM orders' and then ran 'UPDATE t SET n = ''Ada Smith'' WHERE p = ''+49 170''' on prod.",
    "Ran 'SELECT id FROM orders' and then ran 'UPDATE t SET n = ''[redacted:value]'' WHERE p = ''[redacted:value]''' on prod.",
  ],
  [
    "Ran 'SELECT 1 FROM a' and it's fine. Then INSERT INTO t VALUES ('Ada Smith', '+49 170'); didn't work.",
    "Ran 'SELECT 1 FROM a' and it's fine. Then INSERT INTO t VALUES ('[redacted:value]', '[redacted:value]'); didn't work.",
  ],
  // Here a value can start after the keyword.
  [
    "Ran 'SELECT * FROM t WHERE born > date' 2020-01-01' on prod.",
    "Ran 'SELECT * FROM t WHERE born > date'[redacted:value]' on prod.",
  ],
  [
    "CREATE USER bob IDENTIFIED BY 'hunter2'; Ada's next.",
    "CREATE USER bob IDENTIFIED BY '[redacted:value]'; Ada's next.",
  ],
  ['ALTER USER bob IDENTIFIED WITH x BY "hunter2"', 'ALTER USER bob IDENTIFIED WITH x BY "[redacted:value]"'],
  ["SET PASSWORD FOR bob = 'hunter2'", "SET PASSWORD FOR bob = '[redacted:value]'"],
  ["ALTER USER bob WITH PASSWORD 'hunter2'", "ALTER USER bob WITH PASSWORD '[redacted:secret]'"],
  // Two digits can also start a value that was cut off.
  ["INSERT INTO t VALUES (1, '49 170 12", "INSERT INTO t VALUES (1, '[redacted:value]"],
  ["SELECT a FROM b WHERE c between '49 170 12", "SELECT a FROM b WHERE c between '[redacted:value]"],
  // The label that says more stays.
  [
    "update users set password = 'x y', email = 'ada@example.com'",
    "update users set password = '[redacted:secret]', email = '[redacted:email]'",
  ],
])('blanks only the quoted values of %j', (text, expected) => {
  expect(scrubWritten(text)).toBe(expected)
  expect(scrubWritten(expected)).toBe(expected)
})

test('leaves no quoted value in any mix of statements', { timeout: 30_000 }, () => {
  const secret = 'planted'
  const values = [
    ...[secret, `+49 ${secret}`, `%${secret}%`, ` ${secret} `, `O''${secret}`, `${secret}\\'s x`, `.${secret}`],
    ...[`(${secret})`, `${secret} or`, `${secret}=`, `${secret}, `, `{"a":"${secret}"}`, '', 'date', `;${secret};`],
    `${secret}\n${secret}`,
    ...[`C:\\\\${secret}`, `[${secret}]`, `\`${secret}\``, `~${secret}`, `90s ${secret}`, `til ${secret}`],
  ]
  let seed = 1
  const pick = <T>(list: T[]): T => {
    seed = (seed * 48_271) % 2_147_483_647
    return list[seed % list.length] as T
  }
  for (let count = 0; count < 8_000; count++) {
    // Inside a string of SQL every quote is doubled.
    let isInside = false
    const value = () => {
      const quoted = `'${pick(values)}'`
      return isInside ? quoted.replaceAll("'", "''") : quoted
    }
    const condition = () =>
      pick([
        () => `a = ${value()}`,
        () => `b LIKE${value()}`,
        () => `"c" IN (${value()},${value()})`,
        () => `d = ${value()}||${value()}`,
        () => `e ~* ${value()}`,
        () => `f > now() - interval ${value()}`,
        () => `g between${value()} and ${value()}`,
        () => `case when h=1 then ${value()} else${value()} end = 1`,
        () => `i = lower(${value()})::text`,
      ])()
    const statement = () =>
      pick([
        () => `SELECT * FROM t WHERE ${condition()} AND ${condition()} or ${condition()}`,
        () => `update t set a = ${value()}, b=${value()} where ${condition()}\n AND ${condition()}`,
        () => `INSERT INTO t (a, b) VALUES (${value()},${value()}), (${value()}, ${value()})`,
      ])()
    const quoted = () => {
      isInside = pick([true, false, false, false])
      const mark = isInside ? "'" : pick(['', '"', '`'])
      return `${mark}${statement()}${mark}`
    }
    const start = pick([
      '',
      "Ran 'SELECT * FROM a ORDER BY time' on prod. Ada's next: ",
      'Ran "SELECT 1 FROM e" and then ',
    ])
    const text = `${start}${quoted()}${pick([' and ', '. Then ', "; it's "])}${quoted()}${pick(['', ' on prod', "; that's it"])}`
    expect(scrubWritten(text), JSON.stringify(text)).not.toContain(secret)
  }
})

test.each(PLANTED_IN_WRITTEN)('removes $name', ({ text, secret }) => {
  const scrubbed = scrubWritten(`before ${text}`)
  expect(scrubbed).not.toContain(secret)
  expect(scrubbed).toMatch(/^before /)
  expect(scrubWritten(scrubbed)).toBe(scrubbed)
})

// The value of a parameter whose name says nothing about a secret.
const KEPT = ["/search?name=O'Brien,planted"]
const REMOVED = SHAPES.filter((shape) => !KEPT.includes(shape))

test('removes the secret from every shape, alone and next to another', () => {
  expect(REMOVED).toHaveLength(SHAPES.length - KEPT.length)
  for (const first of REMOVED) {
    expect(scrubWritten(first), first).not.toContain('planted')
    if (first.includes('cut off')) continue // its open quote may end inside the second text
    for (const second of REMOVED) {
      const text = `${first}\n${second}`
      const scrubbed = scrubWritten(text)
      expect(scrubbed, text).not.toContain('planted')
      expect(scrubWritten(scrubbed), text).toBe(scrubbed)
    }
  }
})

// Again a parameter whose name says nothing about a secret.
const isKept = (text: string) => text.startsWith('/search?aaa')

test.each([...LONG, ...UNUSUAL].filter((text) => !isKept(text)))('removes the secret from the unusual text %#', (text) => {
  const scrubbed = scrubWritten(text)
  expect(scrubbed).not.toContain('hunter2')
  expect(scrubbed).not.toContain('12345678')
  expect(scrubWritten(scrubbed)).toBe(scrubbed)
})

test('reaches a stable result however deep a text is nested', () => {
  for (const text of [
    `pass${String.raw`\u001b[`.repeat(500)}${'0m'.repeat(500)}word=hunter2`,
    String.raw`${'?'.repeat(50)}a\b=x`,
    `Bearer ${'+'.repeat(50)}hunter2`,
    `${'delete from "'.repeat(20)}insert into a values ('hunter2')`,
    String.raw`${'?a'.repeat(50)}\b=x`,
  ]) {
    expect(scrubWritten(scrubWritten(text))).toBe(scrubWritten(text))
    expect(scrubWritten(text)).not.toContain('hunter2')
  }
})

test('scrubbing twice is the same as scrubbing once, for any mix of pieces', { timeout: 30_000 }, () => {
  const pieces = [
    "'", "''", '"', '= "', "\\'", '\\', 'a', ' ', '\n', 'delete from a ', 'SELECT ', 'from ', 'update a set b = ', '%27',
    '\\u0027', 'N', 'password=', '?code=', '&sig=', '#', '/', 'https://', 'bob:pa', '@', '%40', '%3A%2F%2F', MIXED, '[', ']',
    '%253A', '//', ';', '`', 'like', "'cause", "'90s", 'hooks.slack.com/services/', '||', 'or',
    '4111 1111 1111 1111', 'ada@example.com', '=', ',', '(', ')', 'eyJhbGciOiJI', '.', '1',
  ]
  let seed = 1
  for (let count = 0; count < 30_000; count++) {
    let text = count % 2 ? 'delete from a where ' : ''
    for (let length = 0; length < 12; length++) {
      seed = (seed * 48_271) % 2_147_483_647
      text += pieces[seed % pieces.length]
    }
    const once = scrubWritten(text)
    expect(scrubWritten(once), JSON.stringify(text)).toBe(once)
  }
})

test.each([
  ['', '?code='],
  ['?code=', '\\'],
  ['https://a?', ')'],
  ['https://a?code=', ')'],
  ['', 'http://?'],
  ['', '%3A%2F%2Fa'],
  ['', '&a-signature'],
  ['a/', 'a1b2c3d4e5f6g7h8'],
  ['a/', 'a1b2c3d4e5f6g7 '],
  ['delete from a; ', "'a\n"],
  ['delete from a; ', "''\n"],
  ['delete from a; ', '="a\n'],
  ['delete from a; ', ' "'],
  ['delete from a; ', '\\'],
  ['delete from a; ', "'\\"],
  ['delete from a; ', '%27a\n'],
  ['delete from a; =', ' '],
  ['delete from a; ', "''a"],
  ['delete from a; ', "''a\n"],
  ['delete from a; ', "like'"],
  ['delete from a; ', "'cause "],
  ['delete from a; ', '"a'],
  ['delete from a; ', '`'],
  ["'delete from a; ", "a' "],
  ["'delete from a; ", "=' "],
  ['', "'select a from b' "],
  ['https://a?', '%25'],
  ['https://a?', '%3A//'],
  ['https://a?', '[code'],
  ['https://a?', ';'],
  ['https://a?', '4111%20'],
  ['', 'hooks.slack.com/services/'],
  ['', "'select 1 from e' "],
  ['', "select 1 from e ''''' "],
  ['', 'grant '],
  ['', 'set password for '],
  ['', 'https%253A%252F%252Fa'],
  ['', 'https://a:$'],
])('stays fast on %j followed by many %j', (start, piece) => {
  // The longest comment, all in characters that count as two. The labels make some of these texts six times longer.
  const text = (start + piece.repeat(8000)).slice(0, 8000)
  const times = Array.from({ length: 64 }, () => {
    const started = performance.now()
    scrubWritten(text)
    return performance.now() - started
  })
  // Judged by the fastest run, as in scrub.test.ts. But a request has one such text and not many, so each may take
  // longer than there. hostile-input.test.ts checks that the time grows with the length only.
  expect(Math.min(...times)).toBeLessThan(50)
})
