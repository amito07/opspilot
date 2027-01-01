import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Role } from '../../src/auth/session.js'
import { configureApp } from '../../src/http/configure-app.js'
import { log, metric, newSender, type Sender, send } from '../ingestion/sender.js'
import { PLANTED } from '../redaction/planted-secrets.js'
import { addMember, type Http, queryAsAdmin, signIn, startApp, WEB_ORIGIN } from '../test-app.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

async function join(organizationId: string, role: Role): Promise<string> {
  const user = await addMember(organizationId, role)
  return signIn(http, user.email, user.password)
}

/** A service that sends telemetry, and a signed-in admin. */
async function addWorkspace() {
  const sender = await newSender()
  return { sender, admin: await join(sender.organizationId, 'admin') }
}

function setAttributes(cookie: string, serviceId: string, body: object) {
  return http.put(`/v1/services/${serviceId}/attributes`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

const ATTRIBUTES = { 'tenant.plan': 'pro', 'cart.size': 3, 'http.route': '/pay' }

/** Sends the attributes with a new log and metric, and returns what was stored of them. */
async function storedOf({ key, environmentId }: Sender, attributes: object): Promise<unknown[]> {
  const eventId = randomUUID()
  await send(http, key, 'logs', [log({ message: eventId, attributes })]).expect(202)
  const name = `m${eventId.replaceAll('-', '').slice(0, 8).replace(/\d/g, 'x')}`
  await send(http, key, 'metrics', [metric({ name, attributes })]).expect(202)
  const rows = await queryAsAdmin<{ attributes: unknown }>(
    `(select attributes from application_logs where environment_id = $1 order by id desc limit 1)
     union all (select attributes from metric_samples where environment_id = $1 order by id desc limit 1)`,
    [environmentId],
  )
  return rows.map((row) => row.attributes)
}

const entries = (organizationId: string) =>
  queryAsAdmin(
    `select target_id, details from audit_events
     where organization_id = $1 and action = 'service.attributes_changed' order by id`,
    [organizationId],
  )

test('an added name is stored from the next batch on, and a removed one no longer', async () => {
  const { sender, admin } = await addWorkspace()
  const { serviceId, organizationId } = sender
  const listed = { 'http.route': '/pay' }
  expect(await storedOf(sender, ATTRIBUTES)).toEqual([listed, listed])

  const changed = await setAttributes(admin, serviceId, { attributes: ['tenant.plan', 'cart.size'] }).expect(200)
  expect(changed.body).toMatchObject({ id: serviceId, name: 'payment-service', attributes: ['cart.size', 'tenant.plan'] })
  expect(await storedOf(sender, ATTRIBUTES)).toEqual([ATTRIBUTES, ATTRIBUTES])

  const shown = await http.get(`/v1/services/${serviceId}`).set('Cookie', await join(organizationId, 'viewer')).expect(200)
  expect(shown.body).toEqual(changed.body)

  // Another order is no change.
  await setAttributes(admin, serviceId, { attributes: ['cart.size', 'tenant.plan'] }).expect(200)
  await setAttributes(admin, serviceId, { attributes: ['cart.size', 'region'] }).expect(200)
  await setAttributes(admin, serviceId, { attributes: [] }).expect(200)
  expect(await storedOf(sender, ATTRIBUTES)).toEqual([listed, listed])
  expect(await entries(organizationId)).toEqual([
    { target_id: serviceId, details: { added: ['cart.size', 'tenant.plan'], removed: [] } },
    { target_id: serviceId, details: { added: ['region'], removed: ['tenant.plan'] } },
    { target_id: serviceId, details: { added: [], removed: ['cart.size', 'region'] } },
  ])
})

test('the names are for one service', async () => {
  const { sender, admin } = await addWorkspace()
  const other = await newSender()
  await setAttributes(admin, sender.serviceId, { attributes: ['tenant.plan'] }).expect(200)
  expect(await storedOf(other, { 'tenant.plan': 'pro' })).toEqual([{}, {}])
})

test('only an admin of the organization may change them', async () => {
  const { sender } = await addWorkspace()
  const { organizationId, serviceId } = sender
  const body = { attributes: ['tenant.plan'] }
  for (const role of ['engineer', 'viewer'] as const) {
    await setAttributes(await join(organizationId, role), serviceId, body).expect(403)
  }
  const stranger = (await addWorkspace()).admin
  await setAttributes(stranger, serviceId, body).expect(404)
  await setAttributes(stranger, randomUUID(), body).expect(404)
  await setAttributes('', serviceId, body).expect(401)
  await expect(queryAsAdmin('select attributes from services where id = $1', [serviceId])).resolves.toEqual([
    { attributes: [] },
  ])
  expect(await entries(organizationId)).toEqual([])
})

test.each([
  { attributes: undefined },
  { attributes: 'planted.name' },
  { attributes: ['planted.name', 5] },
  { attributes: ['planted.name', 'planted.name'] },
  { attributes: ['planted name'] },
  { attributes: ['planted.password'] },
  { attributes: Array.from({ length: 21 }, (_, index) => `planted.n${index}`) },
])('refuses %j without repeating it', async (body) => {
  const { sender, admin } = await addWorkspace()
  const response = await setAttributes(admin, sender.serviceId, body).expect(400)
  expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field: 'attributes' } } })
  expect(response.text).not.toContain('planted')
  expect(await entries(sender.organizationId)).toEqual([])
})

test('a secret in an added attribute is scrubbed like any other', async () => {
  const { sender, admin } = await addWorkspace()
  await setAttributes(admin, sender.serviceId, { attributes: ['tenant.plan'] }).expect(200)
  const records = PLANTED.map(({ text }) => log({ attributes: { 'tenant.plan': text } }))
  await send(http, sender.key, 'logs', records).expect(202, { accepted: PLANTED.length, duplicates: 0, rejected: [] })
  const rows = await queryAsAdmin<{ value: string }>(
    `select attributes ->> 'tenant.plan' as value from application_logs where environment_id = $1`,
    [sender.environmentId],
  )
  const text = rows.map(({ value }) => value).join('\n')
  expect(text).toContain('[redacted:')
  // Names only, so that a failure does not print the secrets.
  expect(PLANTED.filter(({ secret }) => text.includes(secret)).map(({ name }) => name)).toEqual([])
})

test('accepts 20 names', async () => {
  const { sender, admin } = await addWorkspace()
  const attributes = Array.from({ length: 20 }, (_, index) => `name.n${index}`)
  await setAttributes(admin, sender.serviceId, { attributes }).expect(200)
})

test('ignores a forbidden name that is stored already', async () => {
  const { sender } = await addWorkspace()
  await queryAsAdmin(`update services set attributes = '{db.password,tenant.plan}' where id = $1`, [sender.serviceId])
  const kept = { 'tenant.plan': 'pro' }
  expect(await storedOf(sender, { 'db.password': 'x', ...kept })).toEqual([kept, kept])
})
