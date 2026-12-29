import { randomBytes, randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client, type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { hashPassword, verifyPassword } from '../../src/auth/password.js'
import type { Role } from '../../src/auth/session.js'
import { createToken, hashToken } from '../../src/auth/token.js'
import { PG_POOL } from '../../src/database/database.module.js'
import { configureApp } from '../../src/http/configure-app.js'
import { main } from '../../src/operator/main.js'
import {
  addMember,
  addOrganization,
  addUser,
  captureOutput,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  type TestUser,
  waitUntilBlocked,
  WEB_ORIGIN,
} from '../test-app.js'
import { testUrls } from '../test-database.js'

// Still the real functions, but their calls are counted.
vi.mock('../../src/auth/password.js', { spy: true })

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

afterAll(async () => {
  await app.close()
})

const NEW_PASSWORD = 'correct horse battery'
const USE = 'select app.use_password_reset'

function post(path: string, cookie = '', body?: object) {
  return http.post(`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

function use(token: string, password: unknown = NEW_PASSWORD, cookie = '') {
  return post(`password-resets/${token}`, cookie, { password })
}

function logIn(email: string, password: string) {
  return post('auth/login', '', { email, password })
}

interface Workspace {
  id: string
  admin: TestUser
  cookie: string
}

/** An organization with an admin who is signed in. */
async function addWorkspace(): Promise<Workspace> {
  const { id } = await addOrganization()
  const admin = await addMember(id, 'admin')
  return { id, admin, cookie: await signIn(http, admin.email, admin.password) }
}

async function memberId(organizationId: string, { id }: TestUser): Promise<string> {
  const [row] = await queryAsAdmin<{ id: string }>(
    'select id from organization_members where organization_id = $1 and user_id = $2',
    [organizationId, id],
  )
  return row!.id
}

async function requestReset({ id, cookie }: Workspace, user: TestUser) {
  return post(`members/${await memberId(id, user)}/password-reset`, cookie)
}

async function issue(workspace: Workspace, user: TestUser): Promise<string> {
  const response = await requestReset(workspace, user)
  expect(response.status).toBe(201)
  return (response.body as { token: string }).token
}

function issueAsOperator({ email }: TestUser): Promise<string> {
  return main(['reset-password', '--email', email], { MIGRATOR_DATABASE_URL: testUrls.migrator })
}

async function invite({ cookie }: Workspace, { email }: TestUser): Promise<string> {
  const response = await post('invites', cookie, { email, role: 'viewer' }).expect(201)
  return (response.body as { token: string }).token
}

async function passwordHashOf({ id }: TestUser): Promise<string> {
  const [row] = await queryAsAdmin<{ password_hash: string }>('select password_hash from identity.users where id = $1', [id])
  return row!.password_hash
}

function sessionsOf({ id }: TestUser) {
  return queryAsAdmin('select id from identity.sessions where user_id = $1', [id])
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

/** The link is refused, and nothing about the account changes. */
async function expectDead(token: string, user: TestUser): Promise<void> {
  const before = await passwordHashOf(user)
  const response = await use(token).expect(404)
  expect(response.body).toEqual({ error: { code: 'invalid_link', message: 'This link is not valid, or no longer works' } })
  expect(await passwordHashOf(user)).toBe(before)
}

/** Runs `work` while the account is locked, so that whatever needs it has to queue. */
async function whileLocked({ id }: TestUser, work: () => Promise<void>): Promise<void> {
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    await admin.query('begin')
    await admin.query('select from identity.users where id = $1 for update', [id])
    await work()
    await admin.query('rollback')
  } finally {
    await admin.end()
  }
}

test('sets the new password, and the old one stops working', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'engineer')
  const response = await requestReset(workspace, user)
  expect(response.status).toBe(201)
  const { token, expiresAt } = response.body as { token: string; expiresAt: string }
  expect(response.body).toEqual({ token: expect.stringMatching(/^[\w-]{43}$/) as string, expiresAt })
  expect((Date.parse(expiresAt) - Date.now()) / 3_600_000).toBeCloseTo(24, 1)
  // Asking for a link changes nothing yet.
  await signIn(http, user.email, user.password)

  const used = await use(token).expect(204)
  expect(used.get('Set-Cookie')).toBeUndefined()
  expect((await logIn(user.email, user.password).expect(401)).body).toEqual(errorBody('invalid_login'))
  await signIn(http, user.email, NEW_PASSWORD)
  await signIn(http, workspace.admin.email, workspace.admin.password)
})

test('ends every session of that user, in all browsers', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const cookies = [await signIn(http, user.email, user.password), await signIn(http, user.email, user.password)]
  const response = await use(await issue(workspace, user), NEW_PASSWORD, cookies[0]).expect(204)
  expect(response.get('Set-Cookie')).toBeUndefined()
  for (const cookie of cookies) await http.get('/v1/auth/me').set('Cookie', cookie).expect(401)
  expect(await sessionsOf(user)).toEqual([])
  await http.get('/v1/auth/me').set('Cookie', workspace.cookie).expect(200)
})

test('works once, and a second open link for the same user dies with it', async () => {
  const workspace = await addWorkspace()
  const [user, other] = [await addMember(workspace.id, 'viewer'), await addMember(workspace.id, 'viewer')]
  const tokens = [await issue(workspace, user), await issue(workspace, user), await issueAsOperator(user)]
  const unrelated = await issue(workspace, other)
  await use(tokens[1]!).expect(204)
  for (const token of tokens) await expectDead(token, user)
  await use(unrelated).expect(204)
})

test('two links of one user used at the same moment: one works, without a deadlock', { timeout: 60_000 }, async () => {
  const workspace = await addWorkspace()
  for (let round = 0; round < 10; round++) {
    const user = await addMember(workspace.id, 'viewer')
    // In half of the rounds, only one of them has an admin to check.
    const tokens = [await issue(workspace, user), await (round % 2 ? issueAsOperator(user) : issue(workspace, user))]
    let used: Promise<{ status: number }[]>
    await whileLocked(user, async () => {
      used = Promise.all(tokens.map((token, index) => use(token, `${NEW_PASSWORD} ${index}`)))
      await waitUntilBlocked(USE, 2)
    })
    const statuses = (await used!).map(({ status }) => status)
    expect([...statuses].sort()).toEqual([204, 404])
    await signIn(http, user.email, `${NEW_PASSWORD} ${statuses.indexOf(204)}`)
  }
})

test('refuses a link after 24 hours', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const age = (token: string, by: string) =>
    queryAsAdmin('update identity.password_resets set expires_at = expires_at - $2::interval where token_hash = $1', [
      hashToken(token),
      by,
    ])
  for (const token of [await issue(workspace, user), await issueAsOperator(user)]) {
    await age(token, '24 hours')
    await expectDead(token, user)
  }
  const almost = await issue(workspace, user)
  await age(almost, '23 hours 59 minutes')
  await use(almost).expect(204)
})

test('gives the same answer for an unknown and a malformed link, whatever the body is', async () => {
  for (const token of [createToken().token, 'x', '%20', `${createToken().token}x`]) {
    for (const body of [{ password: NEW_PASSWORD }, { password: 'short' }, { other: 1 }, undefined]) {
      expect((await post(`password-resets/${token}`, '', body).expect(404)).body).toEqual(errorBody('invalid_link'))
    }
  }
})

test('refuses a bad password or a missing Origin, and keeps the link', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  for (const password of ['too short', 'x'.repeat(129), 7, null]) {
    const response = await use(token, password).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field: 'password' } } })
  }
  await post(`password-resets/${token}`, '', { password: NEW_PASSWORD, email: user.email }).expect(400)
  await http.post(`/v1/password-resets/${token}`).send({ password: NEW_PASSWORD }).expect(403)
  await use(token).expect(204)
})

test('checks the link before it hashes a password, and again when saving', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  vi.mocked(hashPassword).mockClear()
  await use(createToken().token).expect(404)
  expect(hashPassword).not.toHaveBeenCalled()

  const other = await addOrganization()
  const { hashPassword: hash } = await vi.importActual<typeof import('../../src/auth/password.js')>(
    '../../src/auth/password.js',
  )
  vi.mocked(hashPassword).mockImplementationOnce(async (password) => {
    await addMember(other.id, 'viewer', user)
    return hash(password)
  })
  await expectDead(token, user)
  await signIn(http, user.email, user.password)
})

test('an admin cannot reset a user who is also in another organization', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  await addMember((await addOrganization()).id, 'viewer', user)
  const response = await requestReset(workspace, user)
  expect(response.status).toBe(409)
  expect(response.body).toEqual(errorBody('operator_reset_required'))
  expect(await queryAsAdmin('select id from identity.password_resets where user_id = $1', [user.id])).toEqual([])
})

test('a link stops working when the user joins another organization', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  const cookie = await signIn(http, user.email, user.password)
  await post(`invites/${await invite(other, user)}/accept`, cookie, {}).expect(200)
  await expectDead(token, user)
  await http.get('/v1/auth/me').set('Cookie', cookie).expect(200)
})

test('a link used while the user joins another organization never leaves both done', { timeout: 60_000 }, async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  for (let round = 0; round < 20; round++) {
    const user = await addMember(workspace.id, 'viewer')
    const [token, invitation] = [await issue(workspace, user), await invite(other, user)]
    const cookie = await signIn(http, user.email, user.password)
    const before = await passwordHashOf(user)

    let using: Promise<{ status: number }>
    let joining: Promise<{ status: number }>
    const startUsing = async () => {
      using = use(token).then((response) => response)
      await waitUntilBlocked(USE)
    }
    const startJoining = async () => {
      joining = post(`invites/${invitation}/accept`, cookie, {}).then((response) => response)
      await waitUntilBlocked('select app.accept_invite_as_user')
    }
    // Both wait for the account. Each is first in half of the rounds.
    await whileLocked(user, async () => {
      for (const start of round % 2 ? [startUsing, startJoining] : [startJoining, startUsing]) await start()
    })
    const statuses = [(await using!).status, (await joining!).status]
    expect([[204, 409], [404, 200]]).toContainEqual(statuses)

    const joined = await queryAsAdmin('select id from organization_members where user_id = $1 and organization_id = $2', [
      user.id,
      other.id,
    ])
    expect(joined).toHaveLength(statuses[1] === 200 ? 1 : 0)
    expect((await passwordHashOf(user)) === before).toBe(statuses[1] === 200)
  }
})

test('a link stops working when its admin is demoted or removed, or the user is', async () => {
  const workspace = await addWorkspace()
  const demote = `update organization_members set role = 'engineer' where user_id = $1`
  const remove = 'delete from organization_members where user_id = $1'
  for (const [change, who] of [
    [demote, 'issuer'],
    [remove, 'issuer'],
    [remove, 'user'],
  ] as const) {
    const issuer = await addMember(workspace.id, 'admin')
    const user = await addMember(workspace.id, 'viewer')
    const cookie = await signIn(http, issuer.email, issuer.password)
    const token = await issue({ ...workspace, cookie }, user)
    await queryAsAdmin(change, [who === 'issuer' ? issuer.id : user.id])
    // Being an admin elsewhere does not help.
    if (who === 'issuer') await addMember((await addOrganization()).id, 'admin', issuer)
    await expectDead(token, user)
  }

  // A demoted user is still a member, so that link stays.
  const user = await addMember(workspace.id, 'admin')
  const token = await issue(workspace, user)
  await queryAsAdmin(demote, [user.id])
  await use(token).expect(204)
})

test('the admin who made the link cannot be demoted while it is being used', async () => {
  const workspace = await addWorkspace()
  const issuer = await addMember(workspace.id, 'admin')
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue({ ...workspace, cookie: await signIn(http, issuer.email, issuer.password) }, user)
  const issuerRow = await memberId(workspace.id, issuer)
  let using: Promise<{ status: number }>
  let demoting: Promise<{ status: number }>
  await whileLocked(user, async () => {
    using = use(token).then((response) => response)
    await waitUntilBlocked(USE)
    demoting = http
      .patch(`/v1/members/${issuerRow}`)
      .set('Origin', WEB_ORIGIN)
      .set('Cookie', workspace.cookie)
      .send({ role: 'viewer' })
      .then((response) => response)
    await waitUntilBlocked('update "organization_members"')
  })
  expect([(await using!).status, (await demoting!).status]).toEqual([204, 200])
})

test('refuses a link when its admin is being demoted at that moment', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    await admin.query('begin')
    await admin.query(`update organization_members set role = 'viewer' where user_id = $1`, [workspace.admin.id])
    const using = use(token).then((response) => response)
    await waitUntilBlocked(USE)
    await admin.query('commit')
    expect((await using).body).toEqual(errorBody('invalid_link'))
  } finally {
    await admin.end()
  }
  await signIn(http, user.email, user.password)
})

test('an admin of another organization gets 404', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const user = await addMember(other.id, 'viewer')
  const shared = await addMember(other.id, 'viewer')
  await addMember((await addOrganization()).id, 'viewer', shared)
  const ids = [await memberId(other.id, user), await memberId(other.id, shared), user.id, randomUUID(), 'not-an-id']
  for (const id of ids) {
    const response = await post(`members/${id}/password-reset`, workspace.cookie).expect(404)
    expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
  }
})

test('viewer and engineer get 403', async () => {
  const workspace = await addWorkspace()
  const target = await addMember(workspace.id, 'viewer')
  for (const role of ['viewer', 'engineer'] satisfies Role[]) {
    const { email, password } = await addMember(workspace.id, role)
    const response = await requestReset({ ...workspace, cookie: await signIn(http, email, password) }, target)
    expect(response.status).toBe(403)
    expect(response.body).toEqual(errorBody('forbidden'))
  }
})

test('a login that was being checked during the reset gets no session', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  const { verifyPassword: verify } = await vi.importActual<typeof import('../../src/auth/password.js')>(
    '../../src/auth/password.js',
  )
  vi.mocked(verifyPassword).mockImplementationOnce(async (password, stored) => {
    const matches = await verify(password, stored)
    expect(matches).toBe(true)
    await use(token).expect(204)
    return matches
  })
  await logIn(user.email, user.password).expect(401)
  expect(await sessionsOf(user)).toEqual([])
})

test('waits for a session that is being created, and then ends it', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    await api.query('begin')
    const { rows } = await api.query('select app.create_session($1, $2, $3) as created', [
      user.id,
      await passwordHashOf(user),
      randomBytes(32),
    ])
    expect(rows).toEqual([{ created: true }])
    const using = use(token).then((response) => response)
    await waitUntilBlocked(USE)
    await api.query('commit')
    expect((await using).status).toBe(204)
  } finally {
    await api.end()
  }
  expect(await sessionsOf(user)).toEqual([])
})

test('the operator can reset a user in several organizations', async () => {
  const user = await addUser()
  for (const role of ['admin', 'viewer'] as const) await addMember((await addOrganization()).id, role, user)
  await use(await issueAsOperator(user)).expect(204)
  await signIn(http, user.email, NEW_PASSWORD)
})

test('clears the login limit', async () => {
  const workspace = await addWorkspace()
  const [user, other] = [await addMember(workspace.id, 'viewer'), await addUser()]
  const token = await issue(workspace, user)
  for (const { email } of [user, other]) {
    for (let attempt = 0; attempt < 10; attempt++) await logIn(email, 'wrong').expect(401)
    await logIn(email, 'wrong').expect(429)
  }
  await use(token).expect(204)
  await signIn(http, user.email, NEW_PASSWORD)
  await logIn(other.email, other.password).expect(429)
})

test('the API role cannot make a link in the name of the operator', async () => {
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    const call = 'select result from app.issue_password_reset($1, $2, sha256(uuidv7()::text::bytea))'
    const values = [await memberId(workspace.id, user), workspace.admin.id]
    // Without a current organization, no member is found.
    expect((await api.query(call, values)).rows).toEqual([{ result: 'not_found' }])
    await api.query(`select set_config('app.org_id', $1, false)`, [workspace.id])
    await expect(api.query(call, [values[0], null])).rejects.toMatchObject({ code: '23514' })
    expect((await api.query(call, values)).rows).toEqual([{ result: 'ok' }])
  } finally {
    await api.end()
  }
})

test('the owner can change the password of an account and nothing else', async () => {
  const user = await addUser()
  const migrator = new Client({ connectionString: testUrls.migrator })
  await migrator.connect()
  try {
    for (const column of ['id', 'email', 'name', 'created_at']) {
      const change = migrator.query(`update identity.users set ${column} = ${column} where id = $1`, [user.id])
      await expect(change, column).rejects.toMatchObject({ code: '42501' })
    }
    await migrator.query(`update identity.users set password_hash = 'new' where id = $1`, [user.id])
  } finally {
    await migrator.end()
  }
  expect(await passwordHashOf(user)).toBe('new')
})

test('a reset leaves no organization set on its connection, and stores only the hash', async () => {
  const workspace = await addWorkspace()
  const token = await issue(workspace, await addMember(workspace.id, 'viewer'))
  const [row] = await queryAsAdmin<{ row: string }>(
    'select r::text as row from identity.password_resets r where token_hash = $1',
    [hashToken(token)],
  )
  expect(row!.row).not.toContain(token)
  expect(row!.row).not.toContain(Buffer.from(token, 'base64url').toString('hex'))

  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    expect((await api.query(`${USE}($1, 'hash') as used`, [hashToken(token)])).rows).toEqual([{ used: true }])
    expect((await api.query('select app.current_org_id() as id')).rows).toEqual([{ id: null }])
  } finally {
    await api.end()
  }
})

test('prints and repeats no token, password or email, also when the database fails', async () => {
  const output = captureOutput()
  const workspace = await addWorkspace()
  const user = await addMember(workspace.id, 'viewer')
  const token = await issue(workspace, user)
  const responses = [
    await use(token, 'short'),
    await use(`${token}x`),
    // Express cannot decode this one.
    await use(`${token}%E0%A4%A`),
    await http.get(`/v1/password-resets/${token}`),
    await post(`password-resets/${token}/x`),
    await http
      .post(`/v1/password-resets/${token}`)
      .set('Origin', WEB_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{'),
  ]
  for (const { status } of responses) expect([400, 404]).toContain(status)

  vi.spyOn(app.get<Pool>(PG_POOL), 'query').mockImplementation(() => {
    throw Object.assign(new Error(`${token} ${user.email}`), { code: 'XX001', detail: user.email })
  })
  responses.push(await use(token).expect(500))

  expect(output.text()).toContain('XX001 at POST /v1/password-resets/:token')
  const seen = output.text() + responses.map(({ text, headers }) => text + JSON.stringify(headers)).join()
  for (const secret of [token, user.email, NEW_PASSWORD]) expect(seen).not.toContain(secret)
})
