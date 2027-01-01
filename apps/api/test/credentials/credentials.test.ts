import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { parseKey } from '../../src/credentials/credential-key.js'
import { configureApp } from '../../src/http/configure-app.js'
import {
  addMember,
  addOrganization,
  captureOutput,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  waitUntilBlocked,
  WEB_ORIGIN,
} from '../test-app.js'
import { testUrls } from '../test-database.js'

const DAY_MS = 24 * 60 * 60 * 1000

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

afterAll(async () => {
  await app.close()
})

function send(method: 'get' | 'post', path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

interface Service {
  id: string
  environments: { id: string; name: string }[]
}

async function addService(cookie: string, name: string): Promise<Service> {
  const body = { name, environments: ['production'] }
  return (await send('post', 'services', cookie, body).expect(201)).body as Service
}

/** A new organization with a signed-in admin and one service. */
async function addWorkspace() {
  const { id } = await addOrganization()
  const user = await addMember(id, 'admin')
  const admin = await signIn(http, user.email, user.password)
  const service = await addService(admin, 'payment-service')
  return { id, user, admin, service, environment: service.environments[0]! }
}

type Workspace = Awaited<ReturnType<typeof addWorkspace>>

interface Credential {
  id: string
  keyId: string
  environment: { id: string; name: string }
  capabilities: string[]
  status: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

async function create({ admin, service, environment }: Workspace, changes: object = {}) {
  const body = { environmentId: environment.id, capabilities: ['logs'], ...changes }
  const response = await send('post', `services/${service.id}/credentials`, admin, body).expect(201)
  return response.body as Credential & { key: string }
}

async function list({ admin, service }: Workspace): Promise<Credential[]> {
  const response = await send('get', `services/${service.id}/credentials`, admin).expect(200)
  return (response.body as { credentials: Credential[] }).credentials
}

function revoke({ admin }: Workspace, id: string) {
  return send('post', `credentials/${id}/revoke`, admin)
}

function ingest(key: string) {
  const record = { timestamp: new Date().toISOString(), severity: 'error', message: 'connection pool exhausted' }
  return http.post('/v1/ingestion/logs').set('Authorization', `Bearer ${key}`).send({ records: [record] })
}

/** Everything a change to credentials could have touched. */
async function stateOf(organizationId: string) {
  const read = (text: string) => queryAsAdmin(text, [organizationId])
  return {
    credentials: await read('select * from integration_credentials where organization_id = $1 order by id'),
    entries: await read('select * from audit_events where organization_id = $1 order by id'),
  }
}

const NOT_FOUND = { error: { code: 'not_found', message: 'Not found' } }

test('a new key sends telemetry', async () => {
  const workspace = await addWorkspace()
  const { key, ...credential } = await create(workspace, { capabilities: ['metrics', 'logs'] })

  expect(key).toMatch(/^opk_[0-9a-f]{16}_[\w-]{43}$/)
  expect(credential).toEqual({
    id: expect.any(String) as string,
    keyId: parseKey(key)!.keyId,
    environment: workspace.environment,
    capabilities: ['metrics', 'logs'],
    status: 'active',
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
  })
  expect((await ingest(key).expect(202)).body).toEqual({ accepted: 1, duplicates: 0, rejected: [] })
  expect(await list(workspace)).toEqual([{ ...credential, lastUsedAt: expect.any(String) as string }])
})

test('shows when a key was last used', async () => {
  const workspace = await addWorkspace()
  const { id, key } = await create(workspace)
  const lastUsed = async () => (await list(workspace))[0]!.lastUsedAt
  const connect = () => http.post('/v1/integrations/test').set('Authorization', `Bearer ${key}`)

  await http.post('/v1/ingestion/metrics').set('Authorization', `Bearer ${key}`).send({ records: [{}] }).expect(403)
  await http.post('/v1/ingestion/logs').set('Authorization', `Bearer ${key}`).send({ records: [] }).expect(400)
  expect(await lastUsed()).toBeNull()

  const startedAt = Date.now()
  await connect().expect(200)
  const first = Date.parse((await lastUsed())!)
  expect(Math.abs(first - startedAt)).toBeLessThan(60_000) // two clocks
  await ingest(key).expect(202)
  const second = Date.parse((await lastUsed())!)
  expect(second).toBeGreaterThan(first)

  // It still shows after the key was revoked.
  const revoked = (await revoke(workspace, id).expect(200)).body as Credential
  expect(Date.parse(revoked.lastUsedAt!)).toBe(second)
  await connect().expect(401)
  expect(Date.parse((await lastUsed())!)).toBe(second)
})

test('a key expires after the given number of days', async () => {
  const workspace = await addWorkspace()
  for (const expiresInDays of [1, 99999]) {
    const { id, createdAt, expiresAt } = await create(workspace, { expiresInDays })
    expect((Date.parse(expiresAt!) - Date.parse(createdAt)) / DAY_MS).toBeCloseTo(expiresInDays, 2)
    const [entry] = await queryAsAdmin<{ details: { expiresAt: string } }>(
      'select details from audit_events where target_id = $1',
      [id],
    )
    expect(entry!.details.expiresAt).toBe(expiresAt)
  }
})

test('the key is shown only once', async () => {
  const workspace = await addWorkspace()
  const output = captureOutput()
  const { key, id } = await create(workspace)
  await ingest(key).expect(202)
  const listed = await send('get', `services/${workspace.service.id}/credentials`, workspace.admin).expect(200)
  const revoked = await revoke(workspace, id).expect(200)
  const refused = await ingest(key).expect(401)
  const logged = output.text()
  vi.restoreAllMocks()

  const { keyId, secretHash } = parseKey(key)!
  expect(listed.text).toContain(keyId)
  const { entries } = await stateOf(workspace.id)
  const places = { list: listed.text, revoked: revoked.text, refused: refused.text, logged, entries }
  const secrets = [key, key.slice(-43), ...(['hex', 'base64', 'base64url'] as const).map((as) => secretHash.toString(as))]
  for (const [place, content] of Object.entries(places)) {
    for (const secret of secrets) expect(JSON.stringify(content), place).not.toContain(secret)
  }
})

test('a revoked key stops working at once', async () => {
  const workspace = await addWorkspace()
  const { key, ...created } = await create(workspace)
  await ingest(key).expect(202)

  const first = (await revoke(workspace, created.id).expect(200)).body as Credential
  const time = expect.stringMatching(/^\d{4}-.*Z$/) as string
  expect(first).toEqual({ ...created, status: 'revoked', revokedAt: time, lastUsedAt: time })
  expect((await ingest(key).expect(401)).body).toMatchObject({ error: { code: 'invalid_credential' } })
  const after = await stateOf(workspace.id)

  // The ID can be written with capitals.
  expect((await revoke(workspace, created.id.toUpperCase()).expect(200)).body).toEqual(first)
  expect(await stateOf(workspace.id)).toEqual(after)
  expect(after.entries.filter((entry) => entry.action === 'credential.revoked')).toHaveLength(1)
})

test('two revocations at the same moment leave one time and one entry', async () => {
  const workspace = await addWorkspace()
  const credential = await create(workspace)
  const client = new Client({ connectionString: testUrls.admin })
  await client.connect()
  try {
    // Holds both back until each of them is on the way.
    await client.query('begin')
    await client.query('select from organizations where id = $1 for no key update', [workspace.id])
    const responses = Promise.all([1, 2].map(() => revoke(workspace, credential.id).then((answer) => answer)))
    await waitUntilBlocked('', 2)
    await client.query('commit')
    const [first, second] = await responses
    expect([first!.status, second!.status]).toEqual([200, 200])
    expect((first!.body as Credential).revokedAt).toMatch(/^\d{4}-.*Z$/)
    expect(second!.body).toEqual(first!.body)
  } finally {
    await client.end()
  }
  const { entries } = await stateOf(workspace.id)
  expect(entries.filter((entry) => entry.action === 'credential.revoked')).toHaveLength(1)
})

test('rotation keeps the other key working', async () => {
  const workspace = await addWorkspace()
  const [old, replacement] = [await create(workspace), await create(workspace)]
  await revoke(workspace, old.id).expect(200)

  await ingest(old.key).expect(401)
  await ingest(replacement.key).expect(202)
  // The newest first.
  expect((await list(workspace)).map(({ id, status }) => [id, status])).toEqual([
    [replacement.id, 'active'],
    [old.id, 'revoked'],
  ])
})

test('lists the status of each', async () => {
  const workspace = await addWorkspace()
  const active = await create(workspace, { expiresInDays: 1 })
  const expired = await create(workspace, { expiresInDays: 1 })
  const revoked = await create(workspace)
  const both = await create(workspace, { expiresInDays: 1 })
  for (const { id } of [revoked, both]) await revoke(workspace, id).expect(200)
  await queryAsAdmin(
    `update integration_credentials set expires_at = now() - interval '1 second' where id = any($1)`,
    [[expired.id, both.id]],
  )

  // The app's own clock is far behind, so only the database's can find the expired one.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2000-01-01T00:00:00Z') })
  expect((await list(workspace)).map(({ id, status }) => [id, status])).toEqual([
    [both.id, 'revoked'],
    [revoked.id, 'revoked'],
    [expired.id, 'expired'],
    [active.id, 'active'],
  ])
})

test('refuses invalid input', async () => {
  const workspace = await addWorkspace()
  const { admin, service, environment } = workspace
  const before = await stateOf(workspace.id)

  const refused = async (changes: object, field: string) => {
    const body = { environmentId: environment.id, capabilities: ['logs'], ...changes }
    const response = await send('post', `services/${service.id}/credentials`, admin, body).expect(400)
    expect(response.body, JSON.stringify(changes)).toMatchObject({
      error: { code: 'invalid_request', details: { field } },
    })
    expect(response.text).not.toContain('planted')
  }
  for (const capabilities of [undefined, null, 'logs', [], ['planted'], ['logs', 'logs'], ['logs', 7]]) {
    await refused({ capabilities }, 'capabilities')
  }
  for (const expiresInDays of [0, -1, 1.5, 100000, '7', null]) await refused({ expiresInDays }, 'expiresInDays')
  for (const environmentId of [undefined, null, 7]) await refused({ environmentId }, 'environmentId')
  const unknown = { environmentId: environment.id, capabilities: ['logs'], planted: 1 }
  const response = await send('post', `services/${service.id}/credentials`, admin, unknown).expect(400)
  expect(response.text).not.toContain('planted')
  expect(await stateOf(workspace.id)).toEqual(before)
})

test('the environment must belong to the service', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const { admin, service, environment } = workspace
  const search = await addService(admin, 'search')
  const before = [await stateOf(workspace.id), await stateOf(other.id)]

  for (const [serviceId, environmentId] of [
    [service.id, search.environments[0]!.id],
    [service.id, other.environment.id],
    [other.service.id, other.environment.id],
    [other.service.id, environment.id],
    [randomUUID(), environment.id],
    ['not-an-id', environment.id],
    [service.id, randomUUID()],
    [service.id, 'not-an-id'],
  ]) {
    const body = { environmentId, capabilities: ['logs'] }
    const response = await send('post', `services/${serviceId}/credentials`, admin, body).expect(404)
    expect(response.body).toEqual(NOT_FOUND)
  }
  expect([await stateOf(workspace.id), await stateOf(other.id)]).toEqual(before)
})

test('another organization’s credential does not exist', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const foreign = await create(other)
  const before = await stateOf(other.id)

  for (const id of [other.service.id, randomUUID(), 'not-an-id']) {
    const response = await send('get', `services/${id}/credentials`, workspace.admin).expect(404)
    expect(response.body).toEqual(NOT_FOUND)
  }
  for (const id of [foreign.id, randomUUID(), 'not-an-id']) {
    expect((await revoke(workspace, id).expect(404)).body).toEqual(NOT_FOUND)
  }
  expect(await list(workspace)).toEqual([])
  expect(await stateOf(other.id)).toEqual(before)
  await ingest(foreign.key).expect(202)
})

test.each(['creating', 'revoking'])('an admin who is demoted while %s waits gets 403', async (change) => {
  const workspace = await addWorkspace()
  const { id, user, admin, service, environment } = workspace
  const credential = await create(workspace)
  const before = await stateOf(id)
  const client = new Client({ connectionString: testUrls.admin })
  await client.connect()
  try {
    // Holds the change back after the guard has let it through.
    await client.query('begin')
    await client.query('select from organizations where id = $1 for no key update', [id])
    const body = { environmentId: environment.id, capabilities: ['logs'] }
    const request =
      change === 'creating'
        ? send('post', `services/${service.id}/credentials`, admin, body)
        : revoke(workspace, credential.id)
    const response = request.then((answer) => answer)
    await waitUntilBlocked('')
    await client.query(`update organization_members set role = 'viewer' where organization_id = $1 and user_id = $2`, [
      id,
      user.id,
    ])
    await client.query('commit')
    expect((await response).status).toBe(403)
  } finally {
    await client.end()
  }
  expect(await stateOf(id)).toEqual(before)
})
