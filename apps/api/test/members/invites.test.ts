import { randomBytes } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client, type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { hashPassword } from '../../src/auth/password.js'
import type { Role } from '../../src/auth/session.js'
import { createToken, hashToken } from '../../src/auth/token.js'
import { PG_POOL } from '../../src/database/database.module.js'
import { configureApp } from '../../src/http/configure-app.js'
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

const PASSWORD = 'correct horse battery'

function post(path: string, cookie: string, body?: object) {
  return http.post(`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

function accept(token: string, body: object = {}, cookie = '') {
  return post(`invites/${token}/accept`, cookie, body)
}

async function me(cookie: string) {
  return (await http.get('/v1/auth/me').set('Cookie', cookie).expect(200)).body as {
    user: { email: string; name: string }
    activeOrganization: { id: string; role: Role } | null
    organizations: { id: string; role: Role }[]
  }
}

function cookieOf(response: { get(name: 'Set-Cookie'): string[] | undefined }): string {
  return response.get('Set-Cookie')![0]!.split(';')[0]!
}

interface Workspace {
  id: string
  name: string
  admin: TestUser
  cookie: string
}

/** An organization with an admin who is signed in. */
async function addWorkspace(): Promise<Workspace> {
  const organization = await addOrganization()
  const admin = await addMember(organization.id, 'admin')
  return { ...organization, admin, cookie: await signIn(http, admin.email, admin.password) }
}

function newEmail(): string {
  return `new-${randomBytes(8).toString('hex')}@example.com`
}

async function invite({ cookie }: Workspace, email: string, role: Role = 'viewer'): Promise<string> {
  const response = await post('invites', cookie, { email, role }).expect(201)
  return (response.body as { token: string }).token
}

async function membersOf(organizationId: string) {
  return queryAsAdmin<{ email: string; role: string }>(
    `select u.email, m.role from organization_members m join identity.users u on u.id = m.user_id
     where m.organization_id = $1 order by m.created_at`,
    [organizationId],
  )
}

function accountsWith(email: string) {
  return queryAsAdmin<{ name: string; password_hash: string }>(
    'select name, password_hash from identity.users where email = $1',
    [email],
  )
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

test('a new person sets a name and password, and is signed in with the invited role', async () => {
  const workspace = await addWorkspace()
  const email = newEmail()
  const response = await post('invites', workspace.cookie, { email: ` ${email.toUpperCase()} `, role: 'engineer' })
  expect(response.status).toBe(201)
  const { token, expiresAt } = response.body as { token: string; expiresAt: string }
  expect(response.body).toEqual({ id: expect.any(String) as string, token, expiresAt })
  expect((Date.parse(expiresAt) - Date.now()) / 3_600_000).toBeCloseTo(72, 1)

  // Someone else can be signed in on this computer. Their session ends.
  const other = await addUser()
  const presented = await signIn(http, other.email, other.password)
  const accepted = await accept(token, { name: ' Ada Lovelace ', password: PASSWORD }, presented).expect(200)
  expect(accepted.body).toEqual({})
  expect(accepted.get('Set-Cookie')).toEqual([
    expect.stringMatching(/^__Host-opspilot_session=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax$/),
  ])
  await http.get('/v1/auth/me').set('Cookie', presented).expect(401)
  expect(await me(cookieOf(accepted))).toMatchObject({
    user: { email, name: 'Ada Lovelace' },
    activeOrganization: { id: workspace.id, role: 'engineer' },
    organizations: [{ id: workspace.id }],
  })
  await signIn(http, email, PASSWORD)
})

test('refuses a bad name or password, and keeps the invite', async () => {
  const workspace = await addWorkspace()
  const email = newEmail()
  const token = await invite(workspace, email)
  const good = { name: 'Ada', password: PASSWORD }
  for (const [body, details] of [
    [{}, { field: 'name' }],
    [{ ...good, name: ' ' }, { field: 'name' }],
    [{ ...good, name: 'x'.repeat(81) }, { field: 'name' }],
    [{ name: 'Ada' }, { field: 'password' }],
    [{ ...good, password: 'too short' }, { field: 'password' }],
    // The email comes from the invite.
    [{ ...good, email: 'other@example.com' }, undefined],
  ] as const) {
    const { error } = (await accept(token, body).expect(400)).body as { error: Record<string, unknown> }
    expect(error).toMatchObject({ code: 'invalid_request' })
    expect(error.details).toEqual(details)
  }
  await http.post(`/v1/invites/${token}/accept`).send(good).expect(403)
  expect(hashPassword).toHaveBeenCalledTimes(1) // for the admin
  expect(await accountsWith(email)).toEqual([])
  await accept(token, good).expect(200)
})

test('an existing account must sign in, and its password stays the same', async () => {
  const [home, workspace] = [await addOrganization(), await addWorkspace()]
  const user = await addMember(home.id, 'admin')
  const token = await invite(workspace, user.email.toUpperCase(), 'engineer')
  const before = await accountsWith(user.email)
  const body = { name: 'Mallory', password: 'a password of my choice' }

  const ended = await signIn(http, user.email, user.password)
  await post('auth/logout', ended).expect(204)
  for (const cookie of ['', ended]) {
    const response = await accept(token, body, cookie).expect(409)
    expect(response.body).toEqual(errorBody('sign_in_required'))
    expect(response.get('Set-Cookie')).toBeUndefined()
  }
  expect(await membersOf(workspace.id)).toHaveLength(1)

  const cookie = await signIn(http, user.email, user.password)
  // Even values that no new account could have are ignored.
  await accept(token, { name: 7, password: 'short' }, cookie).expect(200)
  expect(await accountsWith(user.email)).toEqual(before)
  expect(await me(cookie)).toMatchObject({
    user: { email: user.email },
    activeOrganization: { id: workspace.id, role: 'engineer' },
  })
  expect((await me(cookie)).organizations).toHaveLength(2)
})

test('refuses to join with another account', async () => {
  const workspace = await addWorkspace()
  const [invited, other] = [await addUser(), await addUser()]
  const token = await invite(workspace, invited.email)
  const cookie = await signIn(http, other.email, other.password)
  expect((await accept(token, {}, cookie).expect(403)).body).toEqual(errorBody('wrong_account'))
  expect((await me(cookie)).organizations).toEqual([])
  await accept(token, {}, await signIn(http, invited.email, invited.password)).expect(200)
})

test('works once, also when used 10 times at the same moment', async () => {
  const workspace = await addWorkspace()
  const [email, user] = [newEmail(), await addUser()]
  const cookie = await signIn(http, user.email, user.password)
  const cases: [token: string, body: object, cookie: string][] = [
    [await invite(workspace, email), { name: 'Ada', password: PASSWORD }, ''],
    [await invite(workspace, user.email), {}, cookie],
  ]
  for (const [token, body, sent] of cases) {
    const responses = await Promise.all(Array.from({ length: 10 }, () => accept(token, body, sent)))
    expect(responses.filter(({ status }) => status === 200)).toHaveLength(1)
    for (const response of [...responses.filter(({ status }) => status !== 200), await accept(token, body, sent)]) {
      expect(response.status).toBe(404)
      expect(response.body).toEqual(errorBody('invalid_link'))
      expect(response.get('Set-Cookie')).toBeUndefined()
    }
  }
  expect((await membersOf(workspace.id)).map((member) => member.email)).toEqual([
    workspace.admin.email,
    email,
    user.email,
  ])
  const sessions = await queryAsAdmin(
    'select s.id from identity.sessions s join identity.users u on u.id = s.user_id where u.email = $1',
    [email],
  )
  expect(sessions).toHaveLength(1)
})

test('refuses an invite that is 72 hours old, replaced, or from someone who is no longer an admin', async () => {
  const workspace = await addWorkspace()
  const good = { name: 'Ada', password: PASSWORD }
  const refused = async (token: string, body: object = good, cookie = '') => {
    const response = await accept(token, body, cookie).expect(404)
    expect(response.body).toEqual({ error: { code: 'invalid_link', message: 'This link is not valid, or no longer works' } })
  }
  const age = (token: string, hours: string) =>
    queryAsAdmin(
      `update invites set expires_at = created_at + interval '72 hours' - $2::interval where token_hash = $1`,
      [hashToken(token), hours],
    )

  const [old, almost] = [await invite(workspace, newEmail()), await invite(workspace, newEmail())]
  await age(old, '72 hours')
  await age(almost, '71 hours 59 minutes')
  await refused(old)
  await accept(almost, good).expect(200)

  const email = newEmail()
  const replaced = await invite(workspace, email)
  const current = await invite(workspace, email, 'engineer')
  await refused(replaced)
  await accept(current, good).expect(200)
  expect(await membersOf(workspace.id)).toContainEqual({ email, role: 'engineer' })

  for (const change of [
    `update organization_members set role = 'engineer' where user_id = $1`,
    'delete from organization_members where user_id = $1',
  ]) {
    const user = await addUser()
    const leaving = await addMember(workspace.id, 'admin')
    // Being an admin elsewhere does not help.
    const cookie = await signIn(http, leaving.email, leaving.password)
    const tokens = [
      await invite({ ...workspace, cookie }, newEmail()),
      await invite({ ...workspace, cookie }, user.email),
    ] as const
    await queryAsAdmin(change, [leaving.id])
    await addMember((await addOrganization()).id, 'admin', leaving)
    await refused(tokens[0])
    await refused(tokens[1], {}, await signIn(http, user.email, user.password))
  }

  for (const token of [createToken().token, 'x', '%20', `${current}x`]) await refused(token)
})

test('two organizations invite the same new email at once: one account, no password overwritten', async () => {
  const workspaces = [await addWorkspace(), await addWorkspace()]
  for (let round = 0; round < 10; round++) {
    const email = newEmail()
    const tokens = await Promise.all(workspaces.map((workspace) => invite(workspace, email)))
    const responses = await Promise.all(
      tokens.map((token, index) => accept(token, { name: `Name ${index}`, password: `${PASSWORD} ${index}` })),
    )
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409])
    const winner = responses.findIndex(({ status }) => status === 200)
    const loser = 1 - winner
    expect(responses[loser]!.body).toEqual(errorBody('sign_in_required'))
    expect(await accountsWith(email)).toMatchObject([{ name: `Name ${winner}` }])
    expect(await membersOf(workspaces[loser]!.id)).not.toContainEqual({ email, role: 'viewer' })

    // The refused link still works, after signing in with the password that was set first.
    const cookie = await signIn(http, email, `${PASSWORD} ${winner}`)
    await accept(tokens[loser]!, {}, cookie).expect(200)
  }
})

test('checks the link before it hashes a password', async () => {
  const workspace = await addWorkspace()
  const email = newEmail()
  const [replaced, token] = [await invite(workspace, email), await invite(workspace, email)]
  vi.mocked(hashPassword).mockClear()
  await accept(replaced, { name: 'Ada', password: PASSWORD }).expect(404)
  await accept(createToken().token, { name: 'Ada', password: PASSWORD }).expect(404)
  expect(hashPassword).not.toHaveBeenCalled()

  // And again when saving, because the link can stop working while the password is hashed.
  const { hashPassword: hash } = await vi.importActual<typeof import('../../src/auth/password.js')>(
    '../../src/auth/password.js',
  )
  vi.mocked(hashPassword).mockImplementationOnce(async (password) => {
    await queryAsAdmin('update invites set replaced_at = now() where token_hash = $1', [hashToken(token)])
    return hash(password)
  })
  const response = await accept(token, { name: 'Ada', password: PASSWORD }).expect(404)
  expect(response.body).toEqual(errorBody('invalid_link'))
  expect(await accountsWith(email)).toEqual([])
})

test('creating an invite does not tell whether the email has an account', async () => {
  const workspace = await addWorkspace()
  const elsewhere = await addMember((await addOrganization()).id, 'viewer')
  const bodies: object[] = []
  for (const email of [newEmail(), elsewhere.email]) {
    const response = await post('invites', workspace.cookie, { email, role: 'viewer' }).expect(201)
    bodies.push(Object.keys(response.body as object))
  }
  expect(bodies[0]).toEqual(bodies[1])

  const response = await post('invites', workspace.cookie, {
    email: workspace.admin.email.toUpperCase(),
    role: 'viewer',
  }).expect(409)
  expect(response.body).toEqual(errorBody('already_member'))
})

test('refuses an invite request that is not valid', async () => {
  const { cookie } = await addWorkspace()
  for (const [body, field] of [
    [{ role: 'viewer' }, 'email'],
    [{ email: 'ada\u200b@example.com', role: 'viewer' }, 'email'],
    [{ email: 'ada@example.com' }, 'role'],
    [{ email: 'ada@example.com', role: 'owner' }, 'role'],
  ] as const) {
    const response = await post('invites', cookie, body).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
  }
})

test('a member who holds an older invite gets already_member, and stays as they are', async () => {
  const workspace = await addWorkspace()
  const user = await addUser()
  const token = await invite(workspace, user.email, 'admin')
  // Only possible outside the API, which replaces the invite.
  await addMember(workspace.id, 'viewer', user)
  const cookie = await signIn(http, user.email, user.password)
  expect((await accept(token, {}, cookie).expect(409)).body).toEqual(errorBody('already_member'))
  expect(await membersOf(workspace.id)).toContainEqual({ email: user.email, role: 'viewer' })
  expect(await queryAsAdmin('select accepted_at from invites where token_hash = $1', [hashToken(token)])).toEqual([
    { accepted_at: null },
  ])
})

test('leaves one open invite when several are made at once', async () => {
  const workspace = await addWorkspace()
  const email = newEmail()
  const tokens = await Promise.all(Array.from({ length: 8 }, () => invite(workspace, email)))
  const open = await queryAsAdmin<{ token_hash: Buffer }>(
    'select token_hash from invites where organization_id = $1 and replaced_at is null',
    [workspace.id],
  )
  expect(open).toHaveLength(1)
  expect(tokens.map((token) => hashToken(token)!.toString('hex'))).toContain(open[0]!.token_hash.toString('hex'))
})

test('an invite made during an acceptance never stays open for a member', async () => {
  const workspace = await addWorkspace()
  for (let round = 0; round < 10; round++) {
    const user = await addUser()
    const cookie = await signIn(http, user.email, user.password)
    const token = await invite(workspace, user.email)
    const [accepted, invited] = await Promise.all([
      accept(token, {}, cookie),
      post('invites', workspace.cookie, { email: user.email, role: 'admin' }),
    ])
    expect([[200, 409], [404, 201]]).toContainEqual([accepted.status, invited.status])
  }
})

test('waits for a change to the account, and then checks the session again', async () => {
  const workspace = await addWorkspace()
  const user = await addUser()
  const cookie = await signIn(http, user.email, user.password)
  const token = await invite(workspace, user.email)
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    // What a password reset does.
    await admin.query('begin')
    await admin.query(`update identity.users set password_hash = 'newer' where id = $1`, [user.id])
    const accepting = accept(token, {}, cookie).then((response) => response)
    await waitUntilBlocked('select app.accept_invite_as_user')
    await admin.query('delete from identity.sessions where user_id = $1', [user.id])
    await admin.query('commit')
    expect((await accepting).body).toEqual(errorBody('sign_in_required'))
  } finally {
    await admin.end()
  }
  expect(await membersOf(workspace.id)).toHaveLength(1)
})

test.each(['an account', 'a new person'])(
  'the admin who made the invite cannot be demoted while %s waits to join',
  async (who) => {
    const workspace = await addWorkspace()
    const creator = await addMember(workspace.id, 'admin')
    const cookie = await signIn(http, creator.email, creator.password)
    const [creatorRow] = await queryAsAdmin<{ id: string }>(
      'select id from organization_members where organization_id = $1 and user_id = $2',
      [workspace.id, creator.id],
    )
    const user = who === 'an account' ? await addUser() : undefined
    const email = user?.email ?? newEmail()
    const token = await invite({ ...workspace, cookie }, email)
    const session = user ? await signIn(http, user.email, user.password) : ''

    const admin = new Client({ connectionString: testUrls.admin })
    await admin.connect()
    try {
      await admin.query('begin')
      // Holds up the acceptance where it locks the account, or where it creates the same one.
      await admin.query(
        user
          ? 'select from identity.users where email = $1 for update'
          : `insert into identity.users (email, name, password_hash) values ($1, 'Other', 'none')`,
        [email],
      )
      const accepting = accept(token, { name: 'Ada', password: PASSWORD }, session).then((response) => response)
      await waitUntilBlocked('select app.accept_invite')
      const demoting = http
        .patch(`/v1/members/${creatorRow!.id}`)
        .set('Origin', WEB_ORIGIN)
        .set('Cookie', workspace.cookie)
        .send({ role: 'viewer' })
        .then((response) => response)
      await waitUntilBlocked('update "organization_members"')
      await admin.query('rollback')
      expect((await accepting).status).toBe(200)
      expect((await demoting).status).toBe(200)
    } finally {
      await admin.end()
    }
  },
)

test('refuses an invite when its admin is being demoted at that moment', async () => {
  const workspace = await addWorkspace()
  const user = await addUser()
  const cookie = await signIn(http, user.email, user.password)
  const token = await invite(workspace, user.email)
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    await admin.query('begin')
    await admin.query(`update organization_members set role = 'viewer' where user_id = $1`, [workspace.admin.id])
    const accepting = accept(token, {}, cookie).then((response) => response)
    await waitUntilBlocked('select app.accept_invite_as_user')
    await admin.query('commit')
    expect((await accepting).body).toEqual(errorBody('invalid_link'))
  } finally {
    await admin.end()
  }
  expect(await membersOf(workspace.id)).toHaveLength(1)
})

test('the API role cannot make an invite in the name of the operator', async () => {
  const { id, admin } = await addWorkspace()
  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    await api.query(`select set_config('app.org_id', $1, false)`, [id])
    const insert = (createdBy: string | null) =>
      api.query(
        `insert into invites (organization_id, email, role, token_hash, created_by)
         values ($1, $2, 'admin', sha256(uuidv7()::text::bytea), $3)`,
        [id, newEmail(), createdBy],
      )
    await expect(insert(null)).rejects.toMatchObject({ code: '42501' })
    await insert(admin.id)
  } finally {
    await api.end()
  }
})

test('stores only the hash, which the API role cannot read', async () => {
  const workspace = await addWorkspace()
  const token = await invite(workspace, newEmail())
  const [row] = await queryAsAdmin<{ row: string }>('select i::text as row from invites i where token_hash = $1', [
    hashToken(token),
  ])
  expect(row!.row).not.toContain(token)
  expect(row!.row).not.toContain(Buffer.from(token, 'base64url').toString('hex'))

  const [api, worker] = [testUrls.api, testUrls.worker].map((connectionString) => new Client({ connectionString }))
  await Promise.all([api!.connect(), worker!.connect()])
  try {
    await expect(api!.query('select token_hash from invites')).rejects.toMatchObject({ code: '42501' })
    await expect(api!.query('update invites set accepted_at = null')).rejects.toMatchObject({ code: '42501' })
    for (const call of [
      `app.find_invite(sha256(''))`,
      `app.accept_invite_as_new_user(sha256(''), 'Ada', 'hash', sha256(''))`,
      `app.accept_invite_as_user(sha256(''), sha256(''))`,
    ]) {
      await expect(worker!.query(`select ${call}`), call).rejects.toMatchObject({ code: '42501' })
      // The same call works for the API, so the refusal comes from the missing grant.
      await api!.query(`select ${call}`)
    }
  } finally {
    await Promise.all([api!.end(), worker!.end()])
  }
})

test('an acceptance leaves no organization set on its connection', async () => {
  const workspace = await addWorkspace()
  const token = await invite(workspace, newEmail())
  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    const { rows } = await api.query(
      `select app.accept_invite_as_new_user($1, 'Ada', 'hash', sha256(uuidv7()::text::bytea)) as result`,
      [hashToken(token)],
    )
    expect(rows).toEqual([{ result: 'ok' }])
    expect((await api.query('select app.current_org_id() as id')).rows).toEqual([{ id: null }])
  } finally {
    await api.end()
  }
})

test('prints and repeats no token, password or email, also when the database fails', async () => {
  const output = captureOutput()
  const workspace = await addWorkspace()
  const email = newEmail()
  const token = await invite(workspace, email)
  const body = { name: 'Ada', password: PASSWORD }
  const responses = [
    await accept(token),
    await accept(`${token}x`, body),
    // Express cannot decode this one.
    await accept(`${token}%E0%A4%A`, body),
    await http.get(`/v1/invites/${token}/accept`),
    await post(`invites/${token}`, ''),
    await http
      .post(`/v1/invites/${token}/accept`)
      .set('Origin', WEB_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{'),
  ]
  for (const { status } of responses) expect([400, 404]).toContain(status)

  vi.spyOn(app.get<Pool>(PG_POOL), 'query').mockImplementation(() => {
    throw Object.assign(new Error(`${token} ${email}`), { code: 'XX001', detail: email })
  })
  responses.push(await accept(token, body).expect(500))

  expect(output.text()).toContain('XX001 at POST /v1/invites/:token/accept')
  const seen = output.text() + responses.map(({ text, headers }) => text + JSON.stringify(headers)).join()
  for (const secret of [token, email, PASSWORD]) expect(seen).not.toContain(secret)
})

const invitesOf = async (cookie: string) =>
  ((await http.get('/v1/invites').set('Cookie', cookie).expect(200)).body as { invites: Record<string, string>[] }).invites

const cancel = (cookie: string, id: string) =>
  http.delete(`/v1/invites/${id}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie)

test('lists the invites that wait, the newest first and without their tokens', async () => {
  const workspace = await addWorkspace()
  const { cookie } = workspace
  const create = async (email: string, role: Role) =>
    (await post('invites', cookie, { email, role }).expect(201)).body as { id: string; token: string }
  const names = ['old', 'expired', 'joined', 'open'].map((name) => `${name}-${randomBytes(6).toString('hex')}@example.com`)
  const [oldEmail, expiredEmail, joinedEmail, openEmail] = names as [string, string, string, string]
  await create(oldEmail, 'viewer')
  const replacement = await create(oldEmail, 'engineer')
  const expired = await create(expiredEmail, 'viewer')
  await queryAsAdmin(`update invites set expires_at = now() - interval '1 minute' where id = $1`, [expired.id])
  const joined = await create(joinedEmail, 'viewer')
  await accept(joined.token, { name: 'Grace', password: PASSWORD }).expect(200)
  const open = await create(openEmail, 'admin')

  const text = expect.any(String) as string
  const invites = await invitesOf(cookie)
  expect(invites).toEqual([
    { id: open.id, email: openEmail, role: 'admin', status: 'open', createdAt: text, expiresAt: text },
    expect.objectContaining({ id: expired.id, status: 'expired' }),
    expect.objectContaining({ id: replacement.id, role: 'engineer', status: 'open' }),
  ])
  for (const { token } of [replacement, open]) {
    expect(JSON.stringify(invites)).not.toContain(token)
    expect(JSON.stringify(invites)).not.toContain(hashToken(token)!.toString('hex'))
  }
})

test('cancels an invite, and its link stops working', async () => {
  const { cookie } = await addWorkspace()
  const email = `cancel-${randomBytes(6).toString('hex')}@example.com`
  const body = (await post('invites', cookie, { email, role: 'viewer' }).expect(201)).body as unknown
  const { id, token } = body as { id: string; token: string }
  await cancel(cookie, id).expect(204)
  await cancel(cookie, id).expect(204)
  expect(await invitesOf(cookie)).toEqual([])
  await accept(token, { name: 'Grace', password: PASSWORD }).expect(404)
  const entries = await queryAsAdmin('select 1 from audit_events where target_id = $1 and action = $2', [id, 'invite.cancelled'])
  expect(entries).toHaveLength(1)
})

test('cannot cancel an accepted invite, or one of another organization', async () => {
  const [{ cookie }, other] = [await addWorkspace(), await addWorkspace()]
  const email = `stays-${randomBytes(6).toString('hex')}@example.com`
  const body = (await post('invites', cookie, { email, role: 'viewer' }).expect(201)).body as unknown
  const { id, token } = body as { id: string; token: string }
  await cancel(other.cookie, id).expect(404)
  expect(await invitesOf(other.cookie)).toEqual([])
  await accept(token, { name: 'Grace', password: PASSWORD }).expect(200)
  await cancel(cookie, id).expect(404)
})
