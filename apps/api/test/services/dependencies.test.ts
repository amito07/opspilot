import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Role } from '../../src/auth/session.js'
import { configureApp } from '../../src/http/configure-app.js'
import { addMember, addOrganization, type Http, queryAsAdmin, signIn, startApp, WEB_ORIGIN } from '../test-app.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

interface Service {
  id: string
  name: string
  dependsOn: { id: string; name: string }[]
  usedBy: { id: string; name: string }[]
}

async function join(organizationId: string, role: Role): Promise<string> {
  const user = await addMember(organizationId, role)
  return signIn(http, user.email, user.password)
}

/** An organization with these services, by name, and a signed-in admin. */
async function addWorkspace(...names: string[]) {
  const { id: organizationId } = await addOrganization()
  const rows = await queryAsAdmin<{ id: string; name: string }>(
    'insert into services (organization_id, name) select $1, unnest($2::text[]) returning id, name',
    [organizationId, names],
  )
  const ids = Object.fromEntries(rows.map(({ id, name }) => [name, id]))
  return { organizationId, ids, admin: await join(organizationId, 'admin') }
}

function put(cookie: string, serviceId: string, body: object) {
  return http.put(`/v1/services/${serviceId}/dependencies`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

async function find(cookie: string, serviceId: string): Promise<Service> {
  return (await http.get(`/v1/services/${serviceId}`).set('Cookie', cookie).expect(200)).body as Service
}

const entries = (organizationId: string) =>
  queryAsAdmin(
    `select target_id, details from audit_events
     where organization_id = $1 and action = 'service.dependencies_changed' order by id`,
    [organizationId],
  )

test('replaces the list, and both services show it', async () => {
  const { organizationId, ids, admin } = await addWorkspace('shop', 'stock', 'fraud')
  const [shop, stock, fraud] = [ids.shop!, ids.stock!, ids.fraud!]
  const changed = await put(admin, shop, { dependsOn: [stock, fraud] }).expect(200)
  expect(changed.body).toMatchObject({
    id: shop,
    dependsOn: [
      { id: fraud, name: 'fraud' },
      { id: stock, name: 'stock' },
    ],
    usedBy: [],
  })
  const viewer = await join(organizationId, 'viewer')
  expect(await find(viewer, shop)).toEqual(changed.body)
  expect(await find(viewer, stock)).toMatchObject({ dependsOn: [], usedBy: [{ id: shop, name: 'shop' }] })
  const list = await http.get('/v1/services').set('Cookie', viewer).expect(200)
  expect((list.body as { services: Service[] }).services).toContainEqual(changed.body)

  // Another order is no change.
  await put(admin, shop, { dependsOn: [fraud, stock] }).expect(200)
  await put(admin, shop, { dependsOn: [fraud] }).expect(200)
  // Two services can call each other.
  await put(admin, fraud, { dependsOn: [shop.toUpperCase()] }).expect(200)
  expect(await find(viewer, fraud)).toMatchObject({ dependsOn: [{ id: shop }], usedBy: [{ id: shop }] })
  await put(admin, shop, { dependsOn: [] }).expect(200)
  expect(await entries(organizationId)).toEqual([
    { target_id: shop, details: { added: ['fraud', 'stock'], removed: [] } },
    { target_id: shop, details: { added: [], removed: ['stock'] } },
    { target_id: fraud, details: { added: ['shop'], removed: [] } },
    { target_id: shop, details: { added: [], removed: ['fraud'] } },
  ])
})

test('only an admin of the organization may change it', async () => {
  const { organizationId, ids, admin } = await addWorkspace('shop', 'stock')
  const stranger = await addWorkspace('other')
  const body = { dependsOn: [ids.stock] }
  for (const role of ['engineer', 'viewer'] as const) {
    await put(await join(organizationId, role), ids.shop!, body).expect(403)
  }
  await put(stranger.admin, ids.shop!, { dependsOn: [] }).expect(404)
  await put(admin, randomUUID(), body).expect(404)
  await put('', ids.shop!, body).expect(401)
  expect(await find(admin, ids.shop!)).toMatchObject({ dependsOn: [] })
  expect(await entries(organizationId)).toEqual([])
})

test('refuses itself, doubles, more than 20, and what is no service of the organization', async () => {
  const names = Array.from({ length: 21 }, (_, index) => `s${index}`)
  const { ids, admin } = await addWorkspace('shop', ...names)
  const stranger = await addWorkspace('other')
  const all = names.map((name) => ids[name]!)
  const lists = [undefined, 'x', [5], ['x'], [ids.shop], [all[0], all[0]!.toUpperCase()], all, [randomUUID()], [stranger.ids.other]]
  for (const dependsOn of lists) {
    const response = await put(admin, ids.shop!, { dependsOn }).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field: 'dependsOn' } } })
  }
  await put(admin, ids.shop!, { dependsOn: all.slice(0, 20) }).expect(200)
})

test('a follow-up belongs to the incident of its parent, and a note to a follow-up', async () => {
  const { organizationId, ids } = await addWorkspace('shop')
  const incident = async (number: number) => {
    const [row] = await queryAsAdmin<{ id: string }>(
      `with place as (insert into service_environments (organization_id, service_id, name)
         values ($1, $2, 'e' || $3::int) returning id)
       insert into incidents (organization_id, service_id, environment_id, title, severity, window_start, window_end, number)
       select $1, $2, id, 'Test', 'sev2', now() - interval '1 hour', now(), $3 from place returning id`,
      [organizationId, ids.shop, number],
    )
    return row!.id
  }
  const start = async (incidentId: string, parent: string | null, note: string | null) => {
    const [row] = await queryAsAdmin<{ id: string }>(
      `insert into investigations (organization_id, incident_id, parent_investigation_id, note)
       values ($1, $2, $3, $4) returning id`,
      [organizationId, incidentId, parent, note],
    )
    return row!.id
  }
  const [one, two] = [await incident(1), await incident(2)]
  const parent = await start(one, null, null)
  await start(one, parent, 'Look at the disk')
  await expect(start(two, parent, null)).rejects.toMatchObject({ code: '23503' })
  await expect(start(one, null, 'Look at the disk')).rejects.toMatchObject({ code: '23514' })
  await expect(start(one, parent, 'x'.repeat(501))).rejects.toMatchObject({ code: '23514' })
})
