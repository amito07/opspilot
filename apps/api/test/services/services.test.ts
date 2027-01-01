import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Role } from '../../src/auth/session.js'
import { configureApp } from '../../src/http/configure-app.js'
import {
  addMember,
  addOrganization,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  waitUntilBlocked,
  WEB_ORIGIN,
} from '../test-app.js'
import { testUrls } from '../test-database.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

type Method = 'get' | 'post' | 'patch'

function send(method: Method, path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

/** Returns the session cookie of a new member. */
async function join(organizationId: string, role: Role): Promise<string> {
  const user = await addMember(organizationId, role)
  return signIn(http, user.email, user.password)
}

/** A new organization with a signed-in admin. */
async function addWorkspace() {
  const { id } = await addOrganization()
  return { id, admin: await join(id, 'admin') }
}

interface Service {
  id: string
  name: string
  createdAt: string
  environments: { id: string; name: string }[]
}

async function create(cookie: string, name: string, environments = ['production']): Promise<Service> {
  return (await send('post', 'services', cookie, { name, environments }).expect(201)).body as Service
}

async function list(cookie: string): Promise<Service[]> {
  return ((await send('get', 'services', cookie).expect(200)).body as { services: Service[] }).services
}

/** Everything a change could have touched. */
async function stateOf(organizationId: string) {
  const read = (text: string) => queryAsAdmin(text, [organizationId])
  return {
    services: await read('select * from services where organization_id = $1 order by id'),
    environments: await read('select * from service_environments where organization_id = $1 order by id'),
    entries: await read('select * from audit_events where organization_id = $1 order by id'),
  }
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

test('an admin creates a service with its environments', async () => {
  const { id, admin } = await addWorkspace()
  const viewer = await join(id, 'viewer')
  const second = await create(admin, 'search', ['staging'])
  const first = await create(admin, 'payment-service', ['staging', 'production', 'dev'])

  const anyId = expect.any(String) as string
  expect(first).toEqual({
    id: anyId,
    name: 'payment-service',
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
    attributes: [],
    environments: ['dev', 'production', 'staging'].map((name) => ({ id: anyId, name })),
    dependsOn: [],
    usedBy: [],
  })
  expect((await send('get', `services/${first.id}`, viewer).expect(200)).body).toEqual(first)
  // By name, not by age.
  expect(await list(viewer)).toEqual([first, second])
})

test('refuses invalid names without repeating them', async () => {
  const { id, admin } = await addWorkspace()
  const service = await create(admin, 'search')
  const before = await stateOf(id)

  const refused = async (method: Method, path: string, body: object, field: string) => {
    const response = await send(method, path, admin, body).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
    expect(response.text).not.toMatch(/Payment|a b|xxxx/)
  }
  for (const name of ['', 'Payment', 'a b', 'x'.repeat(64), 7]) {
    await refused('post', 'services', { name, environments: ['production'] }, 'name')
    await refused('post', 'services', { name: 'billing', environments: ['production', name] }, 'environments')
    await refused('patch', `services/${service.id}`, { name }, 'name')
    await refused('post', `services/${service.id}/environments`, { name }, 'name')
  }
  const many = Array.from({ length: 21 }, (_, index) => `env-${index}`)
  for (const environments of [undefined, 'production', [], many, ['dev', 'dev']]) {
    await refused('post', 'services', { name: 'billing', environments }, 'environments')
  }
  expect(await stateOf(id)).toEqual(before)

  expect((await create(admin, 'billing', many.slice(0, 20))).environments).toHaveLength(20)
})

test('a name is taken only in its own organization', async () => {
  const [{ id, admin }, other] = [await addWorkspace(), await addWorkspace()]
  await create(admin, 'payment-service')
  const search = await create(admin, 'search')
  const before = await stateOf(id)

  for (const response of [
    await send('post', 'services', admin, { name: 'payment-service', environments: ['staging'] }),
    await send('patch', `services/${search.id}`, admin, { name: 'payment-service' }),
  ]) {
    expect(response.status).toBe(409)
    expect(response.body).toEqual(errorBody('name_taken'))
  }
  // Its own name is not taken, and nothing changes.
  expect((await send('patch', `services/${search.id}`, admin, { name: 'search' }).expect(200)).body).toEqual(search)
  expect(await stateOf(id)).toEqual(before)

  await create(other.admin, 'payment-service')
  const renamed = await send('patch', `services/${search.id}`, admin, { name: 'search-v2' }).expect(200)
  expect(renamed.body).toEqual({ ...search, name: 'search-v2' })
  const [row] = await queryAsAdmin<{ later: boolean }>(
    'select updated_at > created_at as later from services where id = $1',
    [search.id],
  )
  expect(row).toEqual({ later: true })
})

test('two admins create the same service at the same moment', async () => {
  const { id, admin } = await addWorkspace()
  const second = await join(id, 'admin')
  const client = new Client({ connectionString: testUrls.admin })
  await client.connect()
  try {
    // Holds both back until each of them is on the way.
    await client.query('begin')
    await client.query('select from organizations where id = $1 for no key update', [id])
    const responses = Promise.all(
      [admin, second].map((cookie) =>
        send('post', 'services', cookie, { name: 'search', environments: ['production'] }).then((answer) => answer),
      ),
    )
    await waitUntilBlocked('', 2)
    await client.query('commit')
    expect((await responses).map(({ status }) => status).sort()).toEqual([201, 409])
  } finally {
    await client.end()
  }
  const { services, entries } = await stateOf(id)
  expect(services).toHaveLength(1)
  expect(entries).toHaveLength(1)
})

test('an admin who is demoted while their change waits gets 403', async () => {
  const { id } = await addOrganization()
  const user = await addMember(id, 'admin')
  const cookie = await signIn(http, user.email, user.password)
  const before = await stateOf(id)
  const client = new Client({ connectionString: testUrls.admin })
  await client.connect()
  try {
    // Holds the change back after the guard has let it through.
    await client.query('begin')
    await client.query('select from organizations where id = $1 for no key update', [id])
    const response = send('post', 'services', cookie, { name: 'search', environments: ['production'] }).then(
      (answer) => answer,
    )
    await waitUntilBlocked('')
    await client.query(`update organization_members set role = 'viewer' where organization_id = $1 and user_id = $2`, [
      id,
      user.id,
    ])
    await client.query('commit')
    const answer = await response
    expect(answer.status).toBe(403)
    expect(answer.body).toEqual(errorBody('forbidden'))
  } finally {
    await client.end()
  }
  expect(await stateOf(id)).toEqual(before)
})

test('a new environment is added once', async () => {
  const { id, admin } = await addWorkspace()
  const service = await create(admin, 'search')
  const path = `services/${service.id}/environments`
  const added = await send('post', path, admin, { name: 'dev' }).expect(201)
  expect(added.body).toEqual({ id: expect.any(String) as string, name: 'dev' })
  const after = await stateOf(id)

  expect((await send('post', path, admin, { name: 'dev' }).expect(409)).body).toEqual(errorBody('name_taken'))
  expect(await stateOf(id)).toEqual(after)
  expect((await send('get', `services/${service.id}`, admin).expect(200)).body).toEqual({
    ...service,
    environments: [added.body, ...service.environments],
  })
})

test('another organization’s service does not exist', async () => {
  const [{ admin }, other] = [await addWorkspace(), await addWorkspace()]
  const foreign = await create(other.admin, 'search')
  const before = await stateOf(other.id)

  for (const id of [foreign.id, randomUUID(), 'not-an-id']) {
    for (const response of [
      await send('get', `services/${id}`, admin),
      await send('patch', `services/${id}`, admin, { name: 'taken' }),
      await send('post', `services/${id}/environments`, admin, { name: 'taken' }),
    ]) {
      expect(response.status).toBe(404)
      expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
    }
  }
  expect(await list(admin)).toEqual([])
  expect(await stateOf(other.id)).toEqual(before)
})
