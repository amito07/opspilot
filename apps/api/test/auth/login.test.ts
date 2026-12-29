import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { hashPassword, verifyPassword } from '../../src/auth/password.js'
import { PG_POOL } from '../../src/database/database.module.js'
import { configureApp } from '../../src/http/configure-app.js'
import { randomName } from '../isolation/fixtures.js'
import {
  addMember,
  addUser,
  captureOutput,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  type TestUser,
  WEB_ORIGIN,
} from '../test-app.js'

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

function post(path: string, body?: object, cookie = '') {
  return http.post(`/v1/auth/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

function me(cookie: string) {
  return http.get('/v1/auth/me').set('Cookie', cookie)
}

async function addOrganization(name = randomName()) {
  const [row] = await queryAsAdmin<{ id: string }>('insert into organizations (name) values ($1) returning id', [name])
  return { id: row!.id, name }
}

function publicFields({ id, email, name }: TestUser) {
  return { id, email, name }
}

const INVALID_LOGIN = { error: { code: 'invalid_login', message: 'The email or password is wrong' } }
const NOT_SIGNED_IN = { error: { code: 'not_signed_in', message: 'Sign in first' } }

test('sets a cookie that is HttpOnly, Secure, SameSite=Lax and for /', async () => {
  const user = await addUser()
  const response = await post('login', { email: user.email, password: user.password }).expect(200)
  expect(response.get('Set-Cookie')).toEqual([
    expect.stringMatching(/^__Host-opspilot_session=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax$/),
  ])
  expect(response.body).toEqual({})
})

test('accepts the email in other capitals and with spaces around it', async () => {
  const user = await addUser()
  await signIn(http, ` ${user.email.toUpperCase()} `, user.password)
})

test('gives the same answer for a wrong password and an unknown email', async () => {
  const { email, password } = await addUser()
  const attempts = [
    { email, password: `${password}!` },
    { email: `nobody-${email}`, password },
    // Outside the rules for a password, so it cannot be right.
    { email, password: 'short' },
    { email, password: password.padEnd(100_000, 'x') },
    { email, password: 123456789012 },
    { email, password: [password] },
    { email },
  ]
  for (const attempt of attempts) {
    vi.mocked(verifyPassword).mockClear()
    const response = await post('login', attempt).expect(401)
    expect(response.body).toEqual(INVALID_LOGIN)
    expect(response.get('Set-Cookie')).toBeUndefined()

    const [call, ...others] = vi.mocked(verifyPassword).mock.calls
    expect(others).toEqual([])
    expect(call![0].length).toBeLessThanOrEqual(128)
    expect(call![1]).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$.{22}\$.{43}$/)
  }
})

test('refuses a password that changed while it was checked', async () => {
  const { email, password, id } = await addUser()
  const newer = await hashPassword('a newer password')
  const { verifyPassword: verify } = await vi.importActual<typeof import('../../src/auth/password.js')>(
    '../../src/auth/password.js',
  )
  vi.mocked(verifyPassword).mockImplementationOnce(async (...values) => {
    const matches = await verify(...values)
    await queryAsAdmin('update identity.users set password_hash = $2 where id = $1', [id, newer])
    return matches
  })
  const response = await post('login', { email, password }).expect(401)
  expect(response.body).toEqual(INVALID_LOGIN)
  expect(response.get('Set-Cookie')).toBeUndefined()
})

test('answers 429 with Retry-After after 10 attempts, even with the right password', async () => {
  const known = await addUser()
  for (const email of [known.email, `nobody-${known.email}`]) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await post('login', { email, password: 'wrong password' }).expect(401)
    }
    vi.mocked(verifyPassword).mockClear()
    const response = await post('login', { email, password: known.password }).expect(429)
    expect(response.body).toEqual({
      error: { code: 'too_many_attempts', message: 'Too many attempts for this email. Try again later' },
    })
    expect(Number(response.get('Retry-After'))).toBeGreaterThan(880)
    expect(Number(response.get('Retry-After'))).toBeLessThanOrEqual(900)
    expect(verifyPassword).not.toHaveBeenCalled()
  }
})

test('counts an attempt that fails later on', async () => {
  captureOutput()
  const { email, password } = await addUser()
  for (let attempt = 0; attempt < 10; attempt++) {
    vi.mocked(verifyPassword).mockRejectedValueOnce(new Error('out of memory'))
    await post('login', { email, password }).expect(500)
  }
  await post('login', { email, password }).expect(429)
})

test.each([
  [{ password: 'long enough password' }],
  [{ email: 'ada\u200b@example.com', password: 'long enough password' }],
  [{ email: 'ada\0@example.com', password: 'long enough password' }],
  [{ email: 'ada@example.com', password: 'long enough password', remember: true }],
  [[]],
])('refuses a login request that is not valid (%#)', async (body) => {
  const response = await post('login', body).expect(400)
  expect(response.body).toMatchObject({ error: { code: 'invalid_request' } })
})

test('me lists every organization with its role', async () => {
  const [first, second] = [await addOrganization(), await addOrganization()]
  const user = await addMember(first.id, 'admin')
  await addMember(second.id, 'viewer', user)
  const response = await me(await signIn(http, user.email, user.password)).expect(200)
  expect(response.body).toEqual({
    user: publicFields(user),
    activeOrganization: { ...first, role: 'admin' },
    organizations: expect.toSatisfy((list: unknown[]) => {
      expect(list).toHaveLength(2)
      expect(list).toEqual(
        expect.arrayContaining([
          { ...first, role: 'admin' },
          { ...second, role: 'viewer' },
        ]),
      )
      return true
    }) as unknown[],
  })
})

test('switching the organization changes the role that applies', async () => {
  const [first, second, foreign] = [await addOrganization(), await addOrganization(), await addOrganization()]
  const user = await addMember(first.id, 'admin')
  await addMember(second.id, 'viewer', user)
  const cookie = await signIn(http, user.email, user.password)

  for (const organizationId of [foreign.id, randomUUID(), 'not-an-id']) {
    const response = await post('active-organization', { organizationId }, cookie).expect(404)
    expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
  }
  await post('active-organization', {}, cookie).expect(400)
  expect((await me(cookie)).body).toMatchObject({ activeOrganization: { ...first, role: 'admin' } })

  await post('active-organization', { organizationId: second.id }, cookie).expect(204)
  expect((await me(cookie)).body).toMatchObject({ activeOrganization: { ...second, role: 'viewer' } })
})

test('the old cookie is refused after logout', async () => {
  const user = await addUser()
  const [ended, kept] = [
    await signIn(http, user.email, user.password),
    await signIn(http, user.email, user.password),
  ]
  const response = await post('logout', undefined, ended).expect(204)
  expect(response.get('Set-Cookie')).toEqual([
    '__Host-opspilot_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
  ])
  expect((await me(ended).expect(401)).body).toEqual(NOT_SIGNED_IN)
  await me(kept).expect(200)
})

test('a new login ends the session it replaces, a failed one does not', async () => {
  const [first, second] = [await addUser(), await addUser()]
  const replaced = await signIn(http, first.email, first.password)
  const other = await signIn(http, first.email, first.password)
  await post('login', { email: second.email, password: 'wrong password' }, replaced).expect(401)
  await me(replaced).expect(200)

  const response = await post('login', { email: second.email, password: second.password }, replaced).expect(200)
  expect((await me(replaced).expect(401)).body).toEqual(NOT_SIGNED_IN)
  await me(other).expect(200)
  const current = await me(response.get('Set-Cookie')![0]!.split(';')[0]!).expect(200)
  expect(current.body).toMatchObject({ user: publicFields(second) })
})

test('finds its cookie among others, and refuses malformed ones', async () => {
  const user = await addUser()
  const cookie = await signIn(http, user.email, user.password)
  const [name, token] = cookie.split('=') as [string, string]
  for (const header of [`theme=dark; ${cookie}`, `broken;=;a=b=c; %E0%A4%A;${cookie};x="y`]) {
    await me(header).expect(200)
  }
  for (const header of ['', name, `${name}=`, `${name}=%E0%A4%A`, `x${cookie}`, `${name}="${token}"`, `${cookie}x`]) {
    expect((await me(header).expect(401)).body).toEqual(NOT_SIGNED_IN)
  }
})

test('no response may be stored', async () => {
  const requests = [
    http.get('/health'),
    http.get('/unknown'),
    http.get('/v1/auth/me'),
    http.post('/v1/auth/login').set('Content-Type', 'application/json').send('{'),
  ]
  for (const request of requests) expect((await request).get('Cache-Control')).toBe('no-store')
})

test('prints no password, cookie or email, also when the database fails', async () => {
  const output = captureOutput()
  const user = await addUser()
  const { email, password } = user
  const wrong = `wrong-${password}`
  const cookie = await signIn(http, email, password)
  const token = cookie.split('=')[1]!
  const responses = [await post('login', { email, password: wrong }), await post('login', { email: `${email}\u200b`, password })]

  vi.spyOn(app.get<Pool>(PG_POOL), 'query').mockImplementation(() => {
    throw Object.assign(new Error(`${email} ${password} ${token}`), { code: 'XX001', detail: email })
  })
  for (const response of [await post('login', { email, password }), await me(cookie), await post('logout', {}, cookie)]) {
    expect(response.status).toBe(500)
    responses.push(response)
  }

  expect(output.text()).toContain('XX001 at POST /v1/auth/login')
  const seen = output.text() + responses.map(({ text, headers }) => text + JSON.stringify(headers)).join()
  for (const secret of [email, password, token]) expect(seen).not.toContain(secret)
})
