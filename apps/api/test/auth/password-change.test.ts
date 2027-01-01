import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createToken } from '../../src/auth/token.js'
import { configureApp } from '../../src/http/configure-app.js'
import { addMember, addOrganization, addUser, type Http, queryAsAdmin, signIn, startApp, WEB_ORIGIN } from '../test-app.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

const NEW_PASSWORD = 'correct horse battery'

function change(cookie: string, currentPassword: unknown, newPassword: unknown = NEW_PASSWORD) {
  return http
    .put('/v1/auth/password')
    .set('Origin', WEB_ORIGIN)
    .set('Cookie', cookie)
    .send({ currentPassword, newPassword })
}

function logIn(email: string, password: string) {
  return http.post('/v1/auth/login').set('Origin', WEB_ORIGIN).send({ email, password })
}

const me = (cookie: string) => http.get('/v1/auth/me').set('Cookie', cookie)

test('replaces the password, keeps this session and ends the others', async () => {
  const { email, password } = await addUser()
  const [here, phone, laptop] = [
    await signIn(http, email, password),
    await signIn(http, email, password),
    await signIn(http, email, password),
  ]
  await change(here, password).expect(204)

  await me(here).expect(200)
  await me(phone).expect(401)
  await me(laptop).expect(401)
  await logIn(email, password).expect(401)
  await logIn(email, NEW_PASSWORD).expect(200)
})

test('works without an organization, and leaves other people alone', async () => {
  const [user, other] = [await addUser(), await addUser()]
  const otherCookie = await signIn(http, other.email, other.password)
  await change(await signIn(http, user.email, user.password), user.password).expect(204)
  await me(otherCookie).expect(200)
  await logIn(other.email, other.password).expect(200)
})

test('cancels the reset links that are still open', async () => {
  const { id } = await addOrganization()
  const user = await addMember(id, 'engineer')
  const { token, hash } = createToken()
  await queryAsAdmin('insert into identity.password_resets (user_id, token_hash) values ($1, $2)', [user.id, hash])
  await change(await signIn(http, user.email, user.password), user.password).expect(204)
  const used = await http.post(`/v1/password-resets/${token}`).set('Origin', WEB_ORIGIN).send({ password: 'another password' })
  expect(used.status).toBe(404)
  await logIn(user.email, NEW_PASSWORD).expect(200)
})

test('refuses a wrong current password, and after ten of them every attempt', async () => {
  const { email, password } = await addUser()
  const cookie = await signIn(http, email, password)
  for (const wrong of ['not the password', undefined, 5]) {
    const response = await change(cookie, wrong).expect(403)
    expect(response.body).toMatchObject({ error: { code: 'wrong_password' } })
  }
  for (let attempt = 4; attempt <= 10; attempt++) await change(cookie, 'not the password').expect(403)
  const refused = await change(cookie, password).expect(429)
  expect(refused.body).toMatchObject({ error: { code: 'too_many_attempts' } })
  expect(Number(refused.get('Retry-After'))).toBeGreaterThan(0)
  await logIn(email, password).expect(429)
})

test('checks the new password first, without using up an attempt', async () => {
  const { email, password } = await addUser()
  const cookie = await signIn(http, email, password)
  for (let attempt = 1; attempt <= 11; attempt++) {
    const response = await change(cookie, 'not the password', 'eleven char').expect(400)
    expect(response.body).toMatchObject({ error: { details: { field: 'newPassword' } } })
  }
  await change(cookie, password).expect(204)
})

test('lets only one of two changes at the same moment succeed', async () => {
  const { email, password } = await addUser()
  const [first, second] = [await signIn(http, email, password), await signIn(http, email, password)]
  const results = await Promise.all([change(first, password, 'the first password'), change(second, password, 'the second password')])
  const statuses = results.map(({ status }) => status)
  expect(statuses.filter((status) => status === 204)).toHaveLength(1)
  const winner = statuses.indexOf(204)
  await logIn(email, ['the first password', 'the second password'][winner]!).expect(200)
  await logIn(email, ['the first password', 'the second password'][1 - winner]!).expect(401)
})
