import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { Role } from '../../src/auth/session.js'
import { configureApp } from '../../src/http/configure-app.js'
import {
  addMember,
  addOrganization,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  type TestUser,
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

type Method = 'get' | 'post' | 'patch' | 'delete'

function send(method: Method, path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

interface Member extends TestUser {
  memberId: string
  cookie: string
}

async function join(organizationId: string, role: Role, existing?: TestUser): Promise<Member> {
  const user = await addMember(organizationId, role, existing)
  const [row] = await queryAsAdmin<{ id: string }>(
    'select id from organization_members where organization_id = $1 and user_id = $2',
    [organizationId, user.id],
  )
  return { ...user, memberId: row!.id, cookie: await signIn(http, user.email, user.password) }
}

async function rolesIn(organizationId: string): Promise<string[]> {
  const rows = await queryAsAdmin<{ role: string }>(
    'select role from organization_members where organization_id = $1 order by role',
    [organizationId],
  )
  return rows.map(({ role }) => role)
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

const ROUTES: [Method, string][] = [
  ['patch', 'organization'],
  ['get', 'members'],
  ['patch', 'members/:id'],
  ['post', 'members/:id/password-reset'],
  ['delete', 'members/:id'],
  ['post', 'invites'],
]

test.each(ROUTES)('%s %s: only an admin may', async (method, path) => {
  const { id } = await addOrganization()
  const target = await join(id, 'viewer')
  const url = path.replace(':id', target.memberId)
  // Valid for every route, apart from fields that the others do not know. So only the role can cause a 403.
  for (const role of ['viewer', 'engineer'] as const) {
    const { cookie } = await join(id, role)
    expect((await send(method, url, cookie, {}).expect(403)).body).toEqual(errorBody('forbidden'))
  }
  expect((await send(method, url, '', {}).expect(401)).body).toEqual(errorBody('not_signed_in'))
  const { cookie } = await join(id, 'admin')
  expect([200, 201, 204, 400]).toContain((await send(method, url, cookie, {})).status)
})

test('every role reads the organization, only an admin renames it', async () => {
  const [organization, other] = [await addOrganization(), await addOrganization()]
  const cookies: string[] = []
  for (const role of ['viewer', 'engineer', 'admin'] as const) {
    const { cookie } = await join(organization.id, role)
    cookies.push(cookie)
    expect((await send('get', 'organization', cookie).expect(200)).body).toEqual(organization)
  }
  const [viewer, , admin] = cookies as [string, string, string]
  await send('patch', 'organization', viewer, { name: 'Taken' }).expect(403)
  const renamed = { id: organization.id, name: 'Acme Ltd' }
  expect((await send('patch', 'organization', admin, { name: ' Acme Ltd ' }).expect(200)).body).toEqual(renamed)
  expect((await send('get', 'organization', viewer)).body).toEqual(renamed)
  expect(await queryAsAdmin('select id, name from organizations where id = $1', [other.id])).toEqual([other])

  for (const name of ['', ' ', 'x'.repeat(121), 7, undefined]) {
    const response = await send('patch', 'organization', admin, { name }).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field: 'name' } } })
  }
})

test('lists only the active organization’s members', async () => {
  const [first, second] = [await addOrganization(), await addOrganization()]
  const admin = await join(first.id, 'admin')
  const viewer = await join(first.id, 'viewer')
  await addMember(second.id, 'admin', admin)
  const stranger = await join(second.id, 'engineer')
  const summary = ({ memberId: id, email, name }: Member, role: Role) => ({
    id,
    email,
    name,
    role,
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
  })

  const members = async () => {
    const response = await send('get', 'members', admin.cookie).expect(200)
    return (response.body as { members: { email: string }[] }).members
  }
  expect(await members()).toEqual(
    [summary(admin, 'admin'), summary(viewer, 'viewer')].sort((a, b) => (a.email < b.email ? -1 : 1)),
  )
  await send('post', 'auth/active-organization', admin.cookie, { organizationId: second.id }).expect(204)
  expect((await members()).map(({ email }) => email).sort()).toEqual([admin.email, stranger.email].sort())
})

test('an admin changes a role', async () => {
  const { id } = await addOrganization()
  const admin = await join(id, 'admin')
  const target = await join(id, 'viewer')
  // Capitals in an ID make no difference.
  const path = `members/${target.memberId.toUpperCase()}`
  const response = await send('patch', path, admin.cookie, { role: 'engineer' }).expect(200)
  expect(response.body).toMatchObject({ id: target.memberId, email: target.email, role: 'engineer' })
  const me = await send('get', 'auth/me', target.cookie)
  expect(me.body).toMatchObject({ activeOrganization: { role: 'engineer' } })

  for (const role of ['owner', 'Admin', '', null, undefined, ['admin']]) {
    const refused = await send('patch', `members/${target.memberId}`, admin.cookie, { role }).expect(400)
    expect(refused.body).toMatchObject({ error: { code: 'invalid_request', details: { field: 'role' } } })
  }
  expect(await rolesIn(id)).toEqual(['admin', 'engineer'])
})

test('gives 404 for a member of another organization, an unknown ID and a malformed one', async () => {
  const [own, other] = [await addOrganization(), await addOrganization()]
  const { cookie } = await join(own.id, 'admin')
  await join(other.id, 'admin')
  const foreign = await join(other.id, 'viewer')
  for (const id of [foreign.memberId, randomUUID(), 'not-an-id']) {
    for (const response of [
      await send('patch', `members/${id}`, cookie, { role: 'admin' }),
      await send('delete', `members/${id}`, cookie),
    ]) {
      expect(response.status).toBe(404)
      expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
    }
  }
  expect(await rolesIn(other.id)).toEqual(['admin', 'viewer'])
})

test('a removed member’s next request is refused', async () => {
  const { id } = await addOrganization()
  const admin = await join(id, 'admin')
  const target = await join(id, 'admin')
  await send('get', 'members', target.cookie).expect(200)
  await send('delete', `members/${target.memberId}`, admin.cookie).expect(204)
  for (const path of ['members', 'organization']) {
    expect((await send('get', path, target.cookie).expect(403)).body).toEqual(errorBody('no_active_organization'))
  }
  await send('delete', `members/${target.memberId}`, admin.cookie).expect(404)
})

test('refuses to demote or remove the last admin', async () => {
  const [{ id }, other] = [await addOrganization(), await addOrganization()]
  const admin = await join(id, 'admin')
  await join(id, 'engineer')
  // An admin elsewhere does not count.
  await join(other.id, 'admin')
  const path = `members/${admin.memberId}`
  expect((await send('patch', path, admin.cookie, { role: 'viewer' }).expect(409)).body).toEqual(errorBody('last_admin'))
  expect((await send('delete', path, admin.cookie).expect(409)).body).toEqual(errorBody('last_admin'))
  await send('patch', path, admin.cookie, { role: 'admin' }).expect(200)
  expect(await rolesIn(id)).toEqual(['admin', 'engineer'])

  await join(id, 'admin')
  await send('delete', path, admin.cookie).expect(204)
  expect(await rolesIn(id)).toEqual(['admin', 'engineer'])
})

test('keeps one admin when two remove each other at once', { timeout: 60_000 }, async () => {
  const { id } = await addOrganization()
  const pair = [await join(id, 'admin'), await join(id, 'admin')] as const
  const change = (actor: Member, target: Member, action: number) =>
    action === 0
      ? send('delete', `members/${target.memberId}`, actor.cookie)
      : send('patch', `members/${target.memberId}`, actor.cookie, { role: 'viewer' })

  for (let round = 0; round < 20; round++) {
    const [a, b] = pair
    // Every other round, both leave by themselves instead.
    const targets = round % 2 ? [a, b] : [b, a]
    const responses = await Promise.all([
      change(a, targets[0]!, round & 2),
      change(b, targets[1]!, round & 4),
    ])
    expect((await rolesIn(id)).filter((role) => role === 'admin')).toHaveLength(1)
    // The second one is refused under the lock, or already by the guard when the first was quick.
    expect(responses.filter(({ ok }) => ok)).toHaveLength(1)
    expect([403, 409]).toContain(responses.find(({ ok }) => !ok)!.status)

    await queryAsAdmin('delete from organization_members where organization_id = $1', [id])
    for (const member of pair) {
      await addMember(id, 'admin', member)
      const [row] = await queryAsAdmin<{ id: string }>(
        'select id from organization_members where organization_id = $1 and user_id = $2',
        [id, member.id],
      )
      member.memberId = row!.id
    }
  }
})

/** Starts `change`, takes the caller's rights away while it waits for the organization, then lets it continue. */
async function runAfter(rightsChange: string, organizationId: string, caller: Member, change: () => ReturnType<typeof send>) {
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    await admin.query('begin')
    await admin.query('select from organizations where id = $1 for no key update', [organizationId])
    const response = change().then((answer) => answer)
    await waitUntilBlocked('')
    await admin.query(`${rightsChange} where id = $1`, [caller.memberId])
    await admin.query('commit')
    return await response
  } finally {
    await admin.end()
  }
}

const WAITING_CHANGES: [string, (caller: Member, other: Member) => ReturnType<typeof send>][] = [
  ['promoting oneself', (caller) => send('patch', `members/${caller.memberId}`, caller.cookie, { role: 'admin' })],
  ['changing another', (caller, other) => send('patch', `members/${other.memberId}`, caller.cookie, { role: 'admin' })],
  ['removing another', (caller, other) => send('delete', `members/${other.memberId}`, caller.cookie)],
  ['renaming', (caller) => send('patch', 'organization', caller.cookie, { name: 'Taken' })],
]

describe.each([
  ['demoted', "update organization_members set role = 'viewer'", ['admin', 'viewer', 'viewer']],
  ['removed', 'delete from organization_members', ['admin', 'viewer']],
])('refuses a waiting change of an admin who was %s', (_name, rightsChange, rolesAfter) => {
  test.each(WAITING_CHANGES)('%s', async (_change, change) => {
    const organization = await addOrganization()
    await join(organization.id, 'admin')
    const [caller, other] = [await join(organization.id, 'admin'), await join(organization.id, 'viewer')]

    const response = await runAfter(rightsChange, organization.id, caller, () => change(caller, other))
    expect(response.status).toBe(403)
    expect(response.body).toEqual(errorBody('forbidden'))
    expect(await rolesIn(organization.id)).toEqual(rolesAfter)
    expect(await queryAsAdmin('select id, name from organizations where id = $1', [organization.id])).toEqual([organization])
  })
})
