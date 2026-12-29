import { randomBytes, randomUUID } from 'node:crypto'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'
import { testUrls, urlsFor } from '../test-database.js'

// Counting an attempt also removes the expired ones of every email, so these tests need their own database.
const database = `opspilot_accounts_${randomBytes(6).toString('hex')}_test`
const urls = urlsFor(database)
const server = new Client({ connectionString: testUrls.admin })
const admin = new Client({ connectionString: urls.admin })
const api = new Client({ connectionString: urls.api })

const PASSWORD_HASH = 'stored-hash'

beforeAll(async () => {
  await server.connect()
  await setUpDatabase({
    adminUrl: testUrls.admin,
    database,
    passwords: { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' },
  })
  await admin.connect()
  await api.connect()
})

afterAll(async () => {
  await api.end()
  await admin.end()
  await server.query(`drop database if exists ${escapeIdentifier(database)} with (force)`)
  await server.end()
})

interface User {
  id: string
  email: string
}

function randomEmail(): string {
  return `user-${randomBytes(8).toString('hex')}@example.com`
}

async function createUser(email = randomEmail()): Promise<User> {
  const { rows } = await admin.query<User>(
    `insert into identity.users (email, name, password_hash) values ($1, 'Ada', $2) returning id, email`,
    [email, PASSWORD_HASH],
  )
  return rows[0]!
}

async function createOrganization(name: string): Promise<string> {
  const { rows } = await admin.query<{ id: string }>('insert into organizations (name) values ($1) returning id', [name])
  return rows[0]!.id
}

async function join(user: User, organizationId: string, role: string, createdAt = new Date()): Promise<void> {
  await admin.query(
    'insert into organization_members (organization_id, user_id, role, created_at) values ($1, $2, $3, $4)',
    [organizationId, user.id, role, createdAt],
  )
}

async function startSession(user: User): Promise<Buffer> {
  const token = randomBytes(32)
  expect(await createSession(user, token)).toBe(true)
  return token
}

async function createSession(user: User, token: Buffer, passwordHash = PASSWORD_HASH, client = api): Promise<boolean> {
  const { rows } = await client.query<{ created: boolean }>('select app.create_session($1, $2, $3) as created', [
    user.id,
    passwordHash,
    token,
  ])
  return rows[0]!.created
}

async function findSession(token: Buffer) {
  return (await api.query<Record<string, unknown>>('select * from app.find_session($1)', [token])).rows
}

async function countAttempt(email: string, client = api): Promise<number> {
  const { rows } = await client.query<{ wait: number }>('select app.count_login_attempt($1) as wait', [email])
  return rows[0]!.wait
}

async function moveAttempts(email: string, age: string): Promise<void> {
  const { rowCount } = await admin.query(
    `update identity.login_attempts set window_start = now() - $2::interval where email_hash = sha256($1::text::bytea)`,
    [email, age],
  )
  expect(rowCount).toBe(1)
}

async function attemptsExist(email: string): Promise<boolean> {
  const { rowCount } = await admin.query(
    'select from identity.login_attempts where email_hash = sha256($1::text::bytea)',
    [email],
  )
  return rowCount === 1
}

async function moveSession(token: Buffer, age: string, idle: string): Promise<void> {
  await admin.query(
    `update identity.sessions set created_at = now() - $2::interval, last_used_at = now() - $3::interval
     where token_hash = $1`,
    [token, age, idle],
  )
}

async function sessionExists(token: Buffer): Promise<boolean> {
  return (await admin.query('select from identity.sessions where token_hash = $1', [token])).rowCount === 1
}

/** Runs `check` for one item after the other, because they share a connection. */
async function each<T>(items: T[], check: (item: T) => Promise<boolean>): Promise<boolean[]> {
  const results: boolean[] = []
  for (const item of items) results.push(await check(item))
  return results
}

/** Runs `work` with that many API connections open at once. */
async function withConnections<T>(count: number, work: (clients: Client[]) => Promise<T>): Promise<T> {
  const clients = Array.from({ length: count }, () => new Client({ connectionString: urls.api }))
  try {
    await Promise.all(clients.map((client) => client.connect()))
    return await work(clients)
  } finally {
    await Promise.all(clients.map((client) => client.end()))
  }
}

test('stores one account for an email in any capitals', async () => {
  const user = await createUser()
  const found = [{ user_id: user.id, password_hash: PASSWORD_HASH }]
  for (const typed of [user.email, ` \t${user.email.toUpperCase()}\n`]) {
    expect((await api.query('select * from app.find_login($1)', [typed])).rows).toEqual(found)
  }
  await expect(createUser(user.email)).rejects.toMatchObject({ code: '23505' })
  // Any other spelling is refused, so it cannot become a second account.
  await expect(createUser(user.email.toUpperCase())).rejects.toMatchObject({ code: '23514' })
  await expect(createUser(` ${user.email}`)).rejects.toMatchObject({ code: '23514' })
})

test.each([
  ['a no-break space at the end', 'ada@example.com\u00a0'],
  ['a space inside', 'ada love@example.com'],
  ['an ideographic space inside', 'ada\u3000love@example.com'],
  ['a line separator inside', 'ada\u2028@example.com'],
])('refuses an email with %s', async (_, email) => {
  await expect(createUser(email)).rejects.toMatchObject({ code: '23514' })
})

test('finds no login for an unknown email', async () => {
  expect((await api.query('select * from app.find_login($1)', [randomEmail()])).rows).toEqual([])
})

test('refuses the 11th attempt in 15 minutes, and allows one after the window', async () => {
  const email = randomEmail()
  // Spelling must not give extra attempts.
  for (let attempt = 0; attempt < 10; attempt++) {
    expect(await countAttempt(attempt % 2 ? email : ` ${email.toUpperCase()} `)).toBe(0)
  }
  const wait = await countAttempt(email)
  expect(wait).toBeGreaterThan(890)
  expect(wait).toBeLessThanOrEqual(900)

  // A refused attempt does not extend the window.
  await moveAttempts(email, '14 minutes')
  expect(await countAttempt(email)).toBeLessThanOrEqual(60)
  await moveAttempts(email, '15 minutes')
  expect(await countAttempt(email)).toBe(0)
  expect(await countAttempt(email)).toBe(0)
})

test('lets exactly 10 of 30 parallel attempts through', async () => {
  const email = randomEmail()
  const waits = await withConnections(30, (clients) =>
    Promise.all(clients.map((client) => countAttempt(email, client))),
  )
  expect(waits.filter((wait) => wait === 0)).toHaveLength(10)
})

test('removes expired attempts, without waiting for one that is locked', async () => {
  const [held, expired, current] = [randomEmail(), randomEmail(), randomEmail()]
  for (const email of [held, expired, current]) await countAttempt(email)
  await moveAttempts(held, '16 minutes')
  await moveAttempts(expired, '16 minutes')
  await admin.query('begin')
  try {
    await admin.query('select from identity.login_attempts where email_hash = sha256($1::text::bytea) for update', [held])
    await api.query(`set statement_timeout = '3s'`)
    expect(await countAttempt(randomEmail())).toBe(0)
  } finally {
    await admin.query('rollback')
    await api.query('reset statement_timeout')
  }
  expect(await each([held, expired, current], attemptsExist)).toEqual([true, false, true])
})

test('counts parallel attempts for many expired emails without a deadlock', async () => {
  const emails = Array.from({ length: 20 }, randomEmail)
  await withConnections(20, async (clients) => {
    for (let round = 0; round < 10; round++) {
      await Promise.all(clients.map((client, index) => countAttempt(emails[index]!, client)))
      await admin.query(`update identity.login_attempts set window_start = now() - interval '16 minutes'`)
      const waits = await Promise.all(clients.map((client, index) => countAttempt(emails[index]!, client)))
      expect(waits).toEqual(emails.map(() => 0))
    }
  })
})

test('a login clears its attempts and the expired sessions of that user', async () => {
  const [user, other] = [await createUser(), await createUser()]
  const [idle, old, current, others] = [
    await startSession(user),
    await startSession(user),
    await startSession(user),
    await startSession(other),
  ]
  await moveSession(idle, '13 hours', '12 hours')
  await moveSession(old, '7 days', '0')
  await moveSession(others, '7 days', '0')
  await countAttempt(user.email)
  await countAttempt(other.email)
  await startSession(user)
  expect(await each([idle, old, current, others], sessionExists)).toEqual([false, false, true, true])
  expect(await each([user.email, other.email], attemptsExist)).toEqual([false, true])
})

test('a login does not wait for an expired session that is locked', async () => {
  const user = await createUser()
  const [held, expired] = [await startSession(user), await startSession(user)]
  for (const token of [held, expired]) await moveSession(token, '13 hours', '12 hours')
  await admin.query('begin')
  try {
    await admin.query('select from identity.sessions where token_hash = $1 for update', [held])
    await api.query(`set statement_timeout = '3s'`)
    await startSession(user)
  } finally {
    await admin.query('rollback')
    await api.query('reset statement_timeout')
  }
  expect(await each([held, expired], sessionExists)).toEqual([true, false])
})

test('creates no session when the password changed after it was checked', async () => {
  const user = await createUser()
  const token = randomBytes(32)
  expect(await createSession(user, token, 'older-hash')).toBe(false)

  // The harder case: the change is under way when the session is created.
  await admin.query('begin')
  let creating: Promise<boolean>
  try {
    await admin.query(`update identity.users set password_hash = 'newer-hash' where id = $1`, [user.id])
    creating = createSession(user, token)
    await waitUntilBlocked()
    await admin.query('commit')
  } catch (error) {
    await admin.query('rollback')
    throw error
  }
  expect(await creating).toBe(false)
  expect(await sessionExists(token)).toBe(false)
})

/** Waits until an API query in this database waits for a lock. */
async function waitUntilBlocked(): Promise<void> {
  await expect
    .poll(async () => {
      const { rowCount } = await server.query(
        `select from pg_stat_activity where datname = $1 and usename = 'opspilot_api' and wait_event_type = 'Lock'`,
        [database],
      )
      return rowCount
    }, { timeout: 3000 })
    .toBe(1)
}

test('finds a session until 12 idle hours or 7 days in total', async () => {
  const user = await createUser()
  const token = await startSession(user)
  const lookups = async () => [
    (await findSession(token)).length,
    (await api.query('select from app.list_organizations($1)', [token])).rowCount,
  ]
  await join(user, await createOrganization('Acme'), 'viewer')
  expect(await lookups()).toEqual([1, 1])
  await moveSession(token, '6 days 23 hours', '11 hours 59 minutes')
  expect(await lookups()).toEqual([1, 1])
  await moveSession(token, '13 hours', '12 hours')
  expect(await lookups()).toEqual([0, 0])
  await moveSession(token, '7 days', '0')
  expect(await lookups()).toEqual([0, 0])
  expect(await findSession(randomBytes(32))).toEqual([])
})

test('records the last use at most once a minute', async () => {
  const token = await startSession(await createUser())
  const idleSeconds = async () => {
    const { rows } = await admin.query<{ idle: number }>(
      'select extract(epoch from now() - last_used_at)::float8 as idle from identity.sessions where token_hash = $1',
      [token],
    )
    return rows[0]!.idle
  }
  await moveSession(token, '1 hour', '50 seconds')
  await findSession(token)
  expect(await idleSeconds()).toBeGreaterThanOrEqual(50)
  await moveSession(token, '1 hour', '61 seconds')
  await findSession(token)
  expect(await idleSeconds()).toBeLessThan(30)
})

test('shows a changed role, and no organization after a removal', async () => {
  const user = await createUser()
  const [older, newer] = [await createOrganization('Older'), await createOrganization('Newer')]
  await join(user, newer, 'viewer', new Date('2026-02-01'))
  await join(user, older, 'admin', new Date('2026-01-01'))
  const token = await startSession(user)
  const session = {
    user_id: user.id,
    email: user.email,
    name: 'Ada',
    organization_id: older,
    organization_name: 'Older',
    role: 'admin',
  }
  expect(await findSession(token)).toEqual([session])

  const where = 'where organization_id = $1 and user_id = $2'
  await admin.query(`update organization_members set role = 'viewer' ${where}`, [older, user.id])
  expect(await findSession(token)).toEqual([{ ...session, role: 'viewer' }])
  await admin.query(`delete from organization_members ${where}`, [older, user.id])
  expect(await findSession(token)).toEqual([{ ...session, organization_id: null, organization_name: null, role: null }])
})

test('finds a session of a user without an organization', async () => {
  const user = await createUser()
  expect(await findSession(await startSession(user))).toMatchObject([{ user_id: user.id, organization_id: null }])
})

test('switches only to an organization the user belongs to', async () => {
  const [user, other] = [await createUser(), await createUser()]
  const [first, second, foreign] = [
    await createOrganization('First'),
    await createOrganization('Second'),
    await createOrganization('Foreign'),
  ]
  await join(user, first, 'viewer', new Date('2026-01-01'))
  await join(user, second, 'engineer', new Date('2026-02-01'))
  await join(other, foreign, 'admin')
  const token = await startSession(user)
  const otherSession = await startSession(user)
  const switchTo = async (organizationId: string) => {
    const { rows } = await api.query<{ switched: boolean }>('select app.switch_organization($1, $2) as switched', [
      token,
      organizationId,
    ])
    return rows[0]!.switched
  }
  const { rows } = await api.query('select * from app.list_organizations($1)', [token])
  expect(rows).toEqual([
    { id: first, name: 'First', role: 'viewer' },
    { id: second, name: 'Second', role: 'engineer' },
  ])

  expect(await switchTo(foreign)).toBe(false)
  expect(await switchTo(randomUUID())).toBe(false)
  expect(await findSession(token)).toMatchObject([{ organization_id: first }])
  expect(await switchTo(second)).toBe(true)
  expect(await findSession(token)).toMatchObject([{ organization_id: second, role: 'engineer' }])
  expect(await findSession(otherSession)).toMatchObject([{ organization_id: first }])

  await moveSession(token, '13 hours', '12 hours')
  expect(await switchTo(first)).toBe(false)
})

test('ends one session and leaves the others', async () => {
  const user = await createUser()
  const [ended, kept] = [await startSession(user), await startSession(user)]
  await api.query('select app.end_session($1)', [ended])
  expect(await each([ended, kept], sessionExists)).toEqual([false, true])
  expect(await findSession(ended)).toEqual([])
  expect(await findSession(kept)).toHaveLength(1)
})

test('lists only the current organization’s members', async () => {
  const [ada, bob] = [await createUser(), await createUser()]
  const [a, b] = [await createOrganization('A'), await createOrganization('B')]
  await join(ada, a, 'admin')
  await join(ada, b, 'viewer')
  await join(bob, b, 'admin')
  const members = async () => (await api.query<Record<string, unknown>>('select * from app.list_members()')).rows
  expect(await members()).toEqual([])
  await api.query('begin')
  try {
    await api.query(`select set_config('app.org_id', $1, true)`, [a])
    const { rows } = await admin.query('select id, created_at from organization_members where organization_id = $1', [a])
    expect(await members()).toEqual([{ ...rows[0], email: ada.email, name: 'Ada', role: 'admin' }])
  } finally {
    await api.query('rollback')
  }
})

test('the owner cannot write to an organization other than the current one', async () => {
  const user = await createUser()
  const [a, b] = [await createOrganization('A'), await createOrganization('B')]
  await join(user, b, 'viewer')
  const migrator = new Client({ connectionString: urls.migrator })
  await migrator.connect()
  try {
    await migrator.query(`select set_config('app.org_id', $1, false)`, [a])
    // The owner can read these rows, so only the policy for writing keeps them unchanged.
    for (const statement of [
      `update organization_members set role = 'admin' where organization_id = '${b}'`,
      `delete from organization_members where organization_id = '${b}'`,
      `update organizations set name = 'Taken' where id = '${b}'`,
    ]) {
      expect((await migrator.query(statement)).rowCount).toBe(0)
    }
    await expect(
      migrator.query(`insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin')`, [
        b,
        (await createUser()).id,
      ]),
    ).rejects.toMatchObject({ code: '42501' })
  } finally {
    await migrator.end()
  }
})

const CALLS = [
  `app.count_login_attempt('a@example.com')`,
  `app.find_login('a@example.com')`,
  `app.create_session(uuidv7(), 'hash', sha256(''))`,
  `app.find_session(sha256(''))`,
  `app.list_organizations(sha256(''))`,
  `app.switch_organization(sha256(''), uuidv7())`,
  `app.end_session(sha256(''))`,
  'app.list_members()',
  `app.issue_password_reset(uuidv7(), uuidv7(), sha256(''))`,
  `app.check_password_reset(sha256(''))`,
  `app.use_password_reset(sha256(''), 'hash')`,
]

test('the worker role can run none of these functions', async () => {
  const worker = new Client({ connectionString: urls.worker })
  await worker.connect()
  try {
    for (const call of CALLS) {
      await expect(worker.query(`select ${call}`), call).rejects.toMatchObject({ code: '42501' })
      // The same call works for the API, so the refusal comes from the missing grant.
      await api.query(`select ${call}`)
    }
  } finally {
    await worker.end()
  }
})

test.each(['users', 'sessions', 'login_attempts', 'password_resets'])('the API role cannot read identity.%s', async (table) => {
  await expect(api.query(`select from identity.${table}`)).rejects.toMatchObject({ code: '42501' })
})
