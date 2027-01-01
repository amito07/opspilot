import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { sql } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { OPERATOR } from '../../src/audit/audit.js'
import type { Role } from '../../src/auth/session.js'
import { createToken } from '../../src/auth/token.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { configureApp } from '../../src/http/configure-app.js'
import { createIncident, findPlace, insertInvestigation, startInvestigation } from '../../src/incidents/incidents.js'
import { createInvite } from '../../src/members/invites.service.js'
import { createOperatorReset } from '../../src/members/password-resets.service.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { ROUTES } from '../auth/routes.js'
import { addResult } from '../incidents/workspace.js'
import { randomName } from '../isolation/fixtures.js'
import {
  addMember,
  addOrganization,
  type Http,
  queryAsAdmin,
  startApp,
  type TestUser,
  WEB_ORIGIN,
} from '../test-app.js'
import { testUrls } from '../test-database.js'

const operatorPool = new Pool({ connectionString: testUrls.migrator })
const operator = new TenantDatabase(operatorPool)

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await Promise.all([app.close(), operatorPool.end()])
})

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete'

function send(method: Method, path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

interface Person extends TestUser {
  cookie: string
}

interface Member extends Person {
  memberId: string
}

/**
 * Somebody who is signed in. Made without a password, because hashing many of them here would slow down the tests
 * that measure time and run next to these.
 */
async function addPerson(organizationId: string | null = null): Promise<Person> {
  const { token, hash } = createToken()
  const [name, email] = [randomName(), newEmail()]
  const [row] = await queryAsAdmin<{ id: string }>(
    `with person as (insert into identity.users (email, name, password_hash) values ($1, $2, 'none') returning id)
     insert into identity.sessions (user_id, token_hash, active_organization_id)
     select id, $3, $4 from person returning user_id as id`,
    [email, name, hash, organizationId],
  )
  return { id: row!.id, email, name, password: '', cookie: `__Host-opspilot_session=${token}` }
}

async function memberIdOf(organizationId: string, userId: string): Promise<string> {
  const [row] = await queryAsAdmin<{ id: string }>(
    'select id from organization_members where organization_id = $1 and user_id = $2',
    [organizationId, userId],
  )
  return row!.id
}

async function join(organizationId: string, role: Role): Promise<Member> {
  const person = await addPerson(organizationId)
  await addMember(organizationId, role, person)
  return { ...person, memberId: await memberIdOf(organizationId, person.id) }
}

interface Workspace {
  id: string
  name: string
  admin: Member
}

/** An organization with an admin who is signed in. It is not made by the operator, so its log is empty. */
async function addWorkspace(): Promise<Workspace> {
  const organization = await addOrganization()
  return { ...organization, admin: await join(organization.id, 'admin') }
}

interface Row {
  id: string
  actor_type: string
  actor_id: string | null
  action: string
  target_id: string
  incident_id: string | null
  details: Record<string, unknown>
}

/** The oldest first. */
function entriesOf(organizationId: string): Promise<Row[]> {
  return queryAsAdmin<Row>(
    `select id, actor_type, actor_id, action, target_id, incident_id, details from audit_events
     where organization_id = $1 order by id`,
    [organizationId],
  )
}

async function invite({ admin }: Workspace, email: string, role: Role) {
  const response = await send('post', 'invites', admin.cookie, { email, role }).expect(201)
  return response.body as { id: string; token: string }
}

/** Its own entry is in the log after this. */
async function addService({ admin }: Workspace) {
  const body = { name: 'search', environments: ['production'] }
  const response = await send('post', 'services', admin.cookie, body).expect(201)
  return response.body as { id: string; environments: { id: string }[] }
}

/** Its entries and those of its service are in the log after this. */
async function addIncident(workspace: Workspace): Promise<string> {
  const { environments } = await addService(workspace)
  const response = await send('post', 'incidents', workspace.admin.cookie, incidentIn(environments[0]!.id)).expect(201)
  return (response.body as { id: string }).id
}

function incidentIn(environmentId: string) {
  return {
    environmentId,
    title: 'planted title',
    severity: 'sev2',
    from: '2026-12-28T10:00:00Z',
    to: '2026-12-28T10:30:00Z',
  }
}

function newEmail(): string {
  return `${randomName()}@example.com`
}

interface Change {
  request: () => ReturnType<typeof send>
  action: string
  /** The admin, unless this says otherwise. */
  actorId?: () => string | Promise<string>
  /** Read after the request, which may be what creates the target. */
  target: (body: { id: string }) => string
  /** For a change to an incident. */
  incident?: (body: { id: string }) => string
  details: Record<string, unknown>
}

/** For each route that changes something, a request that does so. What it needs is prepared before. */
const CHANGES: Record<string, (workspace: Workspace) => Change | Promise<Change>> = {
  'PATCH v1/organization': ({ id, admin }) => ({
    request: () => send('patch', 'organization', admin.cookie, { name: 'Acme Ltd' }),
    action: 'organization.renamed',
    target: () => id,
    details: {},
  }),
  'PATCH v1/members/:id': async ({ id, admin }) => {
    const { memberId, email } = await join(id, 'viewer')
    return {
      request: () => send('patch', `members/${memberId}`, admin.cookie, { role: 'engineer' }),
      action: 'member.role_changed',
      target: () => memberId,
      details: { from: 'viewer', to: 'engineer', email },
    }
  },
  'DELETE v1/members/:id': async ({ id, admin }) => {
    const { memberId, email } = await join(id, 'engineer')
    return {
      request: () => send('delete', `members/${memberId}`, admin.cookie),
      action: 'member.removed',
      target: () => memberId,
      details: { role: 'engineer', email },
    }
  },
  'POST v1/members/:id/password-reset': async ({ id, admin }) => {
    const { memberId, email } = await join(id, 'viewer')
    return {
      request: () => send('post', `members/${memberId}/password-reset`, admin.cookie),
      action: 'password_reset.created',
      target: () => memberId,
      details: { email },
    }
  },
  'POST v1/invites': ({ admin }) => {
    const email = newEmail()
    return {
      request: () => send('post', 'invites', admin.cookie, { email: email.toUpperCase(), role: 'engineer' }),
      action: 'invite.created',
      target: (body) => body.id,
      details: { role: 'engineer', email },
    }
  },
  'DELETE v1/invites/:id': async (workspace) => {
    const email = newEmail()
    const { id } = await invite(workspace, email, 'viewer')
    return {
      request: () => send('delete', `invites/${id}`, workspace.admin.cookie),
      action: 'invite.cancelled',
      target: () => id,
      details: { role: 'viewer', email },
    }
  },
  'POST v1/services': ({ admin }) => ({
    request: () => send('post', 'services', admin.cookie, { name: 'search', environments: ['staging', 'dev'] }),
    action: 'service.created',
    target: (body) => body.id,
    details: { name: 'search', environments: ['staging', 'dev'] },
  }),
  'PATCH v1/services/:id': async (workspace) => {
    const { id } = await addService(workspace)
    return {
      request: () => send('patch', `services/${id}`, workspace.admin.cookie, { name: 'search-v2' }),
      action: 'service.renamed',
      target: () => id,
      details: { from: 'search', to: 'search-v2' },
    }
  },
  'PUT v1/services/:id/attributes': async (workspace) => {
    const { id } = await addService(workspace)
    return {
      request: () => send('put', `services/${id}/attributes`, workspace.admin.cookie, { attributes: ['tenant.plan'] }),
      action: 'service.attributes_changed',
      target: () => id,
      details: { added: ['tenant.plan'], removed: [] },
    }
  },
  'PUT v1/services/:id/dependencies': async (workspace) => {
    const { id } = await addService(workspace)
    const body = { name: 'database', environments: ['production'] }
    const other = await send('post', 'services', workspace.admin.cookie, body).expect(201)
    const dependsOn = [(other.body as { id: string }).id]
    return {
      request: () => send('put', `services/${id}/dependencies`, workspace.admin.cookie, { dependsOn }),
      action: 'service.dependencies_changed',
      target: () => id,
      details: { added: ['database'], removed: [] },
    }
  },
  'POST v1/services/:id/environments': async (workspace) => {
    const { id } = await addService(workspace)
    return {
      request: () => send('post', `services/${id}/environments`, workspace.admin.cookie, { name: 'dev' }),
      action: 'environment.created',
      target: (body) => body.id,
      details: { serviceId: id, name: 'dev' },
    }
  },
  'POST v1/services/:id/credentials': async (workspace) => {
    const { id, environments } = await addService(workspace)
    const environmentId = environments[0]!.id
    const body = { environmentId, capabilities: ['logs', 'metrics'] }
    return {
      request: () => send('post', `services/${id}/credentials`, workspace.admin.cookie, body),
      action: 'credential.created',
      target: (created) => created.id,
      details: { serviceId: id, environmentId, capabilities: ['logs', 'metrics'], expiresAt: null },
    }
  },
  'POST v1/credentials/:id/revoke': async (workspace) => {
    const { id, environments } = await addService(workspace)
    const environmentId = environments[0]!.id
    const body = { environmentId, capabilities: ['logs'] }
    const response = await send('post', `services/${id}/credentials`, workspace.admin.cookie, body).expect(201)
    const credential = response.body as { id: string }
    return {
      request: () => send('post', `credentials/${credential.id}/revoke`, workspace.admin.cookie),
      action: 'credential.revoked',
      target: () => credential.id,
      details: { serviceId: id, environmentId },
    }
  },
  'POST v1/incidents': async (workspace) => {
    const { environments } = await addService(workspace)
    return {
      request: () => send('post', 'incidents', workspace.admin.cookie, incidentIn(environments[0]!.id)),
      action: 'incident.created',
      target: (body) => body.id,
      incident: (body) => body.id,
      details: { number: 1, severity: 'sev2' },
    }
  },
  'PATCH v1/incidents/:id': async (workspace) => {
    const id = await addIncident(workspace)
    const body = { title: 'planted again', severity: 'sev1' }
    return {
      request: () => send('patch', `incidents/${id}`, workspace.admin.cookie, body),
      action: 'incident.updated',
      target: () => id,
      incident: () => id,
      details: { fields: ['title', 'severity'], severity: { from: 'sev2', to: 'sev1' } },
    }
  },
  'POST v1/incidents/:id/comments': async (workspace) => {
    const id = await addIncident(workspace)
    return {
      request: () => send('post', `incidents/${id}/comments`, workspace.admin.cookie, { body: 'planted comment' }),
      action: 'incident.commented',
      target: (body) => body.id,
      incident: () => id,
      details: {},
    }
  },
  'POST v1/incidents/:id/investigations': async (workspace) => {
    const id = await addIncident(workspace)
    // Otherwise the start changes the status too, which has an entry of its own.
    await queryAsAdmin(`update incidents set status = 'investigating' where id = $1`, [id])
    return {
      request: () =>
        send('post', `incidents/${id}/investigations`, workspace.admin.cookie, {}).set('Idempotency-Key', 'planted-key'),
      action: 'investigation.started',
      target: (body) => body.id,
      incident: () => id,
      details: {},
    }
  },
  'POST v1/investigations/:id/cancel': async (workspace) => {
    const incidentId = await addIncident(workspace)
    const started = await send('post', `incidents/${incidentId}/investigations`, workspace.admin.cookie, {})
      .set('Idempotency-Key', 'key')
      .expect(201)
    const { id } = started.body as { id: string }
    return {
      request: () => send('post', `investigations/${id}/cancel`, workspace.admin.cookie, {}),
      action: 'investigation.cancelled',
      target: () => id,
      incident: () => incidentId,
      details: {},
    }
  },
  'POST v1/hypotheses/:id/reviews': async (workspace) => {
    const id = await addIncident(workspace)
    const { id: investigationId, hypotheses } = await addResult(workspace.id, id)
    const body = { decision: 'rejected', note: 'planted note' }
    return {
      request: () => send('post', `hypotheses/${hypotheses[0]}/reviews`, workspace.admin.cookie, body),
      action: 'hypothesis.reviewed',
      target: () => hypotheses[0],
      incident: () => id,
      details: { decision: 'rejected', investigationId },
    }
  },
}

/** The routes that anyone may call, because the link is what gives the right. */
const PUBLIC_CHANGES: Record<string, (workspace: Workspace) => Change | Promise<Change>> = {
  'POST v1/invites/:token/accept, by a new person': async (workspace) => {
    const email = newEmail()
    const { id, token } = await invite(workspace, email, 'viewer')
    return {
      request: () => send('post', `invites/${token}/accept`, '', { name: 'Ada', password: 'correct horse battery' }),
      action: 'invite.accepted',
      actorId: async () =>
        (await queryAsAdmin<{ id: string }>('select id from identity.users where email = $1', [email]))[0]!.id,
      target: () => id,
      details: { role: 'viewer', email },
    }
  },
  'POST v1/invites/:token/accept, with an account': async (workspace) => {
    const user = await addPerson()
    const { id, token } = await invite(workspace, user.email, 'engineer')
    return {
      request: () => send('post', `invites/${token}/accept`, user.cookie, {}),
      action: 'invite.accepted',
      actorId: () => user.id,
      target: () => id,
      details: { role: 'engineer', email: user.email },
    }
  },
  'POST v1/password-resets/:token': async ({ id, admin }) => {
    const user = await join(id, 'viewer')
    const response = await send('post', `members/${user.memberId}/password-reset`, admin.cookie).expect(201)
    const { token } = response.body as { token: string }
    return {
      request: () => send('post', `password-resets/${token}`, '', { password: 'correct horse battery' }),
      action: 'password_reset.used',
      actorId: () => user.id,
      target: () => user.memberId,
      details: { email: user.email },
    }
  },
}

describe('every change by a member leaves one entry', () => {
  test.each(Object.entries({ ...CHANGES, ...PUBLIC_CHANGES }))('%s', async (_route, prepare) => {
    const workspace = await addWorkspace()
    const { request, action, actorId, target, incident, details } = await prepare(workspace)
    const before = await entriesOf(workspace.id)

    const response = await request()
    expect(response.ok).toBe(true)
    const body = response.body as { id: string }

    const after = await entriesOf(workspace.id)
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.slice(before.length)).toEqual([
      {
        id: expect.any(String) as string,
        actor_type: 'user',
        actor_id: actorId ? await actorId() : workspace.admin.id,
        action,
        target_id: target(body),
        incident_id: incident ? incident(body) : null,
        details,
      },
    ])
    expect(JSON.stringify(after)).not.toContain('planted')
  })
})

test('every route that changes something is in that table', () => {
  // These change only the session or the account of the person who asks.
  const excused = ['POST v1/auth/logout', 'POST v1/auth/active-organization', 'PUT v1/auth/password']
  const changing = Object.entries(ROUTES)
    .filter(([route, access]) => !route.startsWith('GET ') && !['public', 'credential'].includes(access))
    .map(([route]) => route)
  expect([...Object.keys(CHANGES), ...excused].sort()).toEqual(changing.sort())
})

test('a refused change leaves no entry', async () => {
  const workspace = await addWorkspace()
  const { admin } = workspace
  const viewer = await join(workspace.id, 'viewer')
  await send('delete', `members/${admin.memberId}`, admin.cookie).expect(409)
  await send('patch', `members/${admin.memberId}`, admin.cookie, { role: 'viewer' }).expect(409)
  await send('patch', 'organization', viewer.cookie, { name: 'Taken' }).expect(403)
  for (const id of [randomUUID(), (await addWorkspace()).admin.memberId]) {
    await send('delete', `members/${id}`, admin.cookie).expect(404)
    await send('patch', `members/${id}`, admin.cookie, { role: 'admin' }).expect(404)
    await send('post', `members/${id}/password-reset`, admin.cookie).expect(404)
  }
  await send('post', 'invites', admin.cookie, { email: viewer.email, role: 'viewer' }).expect(409)
  expect(await entriesOf(workspace.id)).toEqual([])
})

test('a change to the same value leaves no entry', async () => {
  const workspace = await addWorkspace()
  const { id, name, admin } = workspace
  const viewer = await join(id, 'viewer')
  const same = await send('patch', `members/${viewer.memberId}`, admin.cookie, { role: 'viewer' }).expect(200)
  expect(same.body).toMatchObject({ id: viewer.memberId, email: viewer.email, role: 'viewer' })
  expect((await send('patch', 'organization', admin.cookie, { name }).expect(200)).body).toEqual({ id, name })
  expect(await entriesOf(id)).toEqual([])
})

describe('the changes by the operator', () => {
  const place = { service: 'payment-service', environment: 'production' }
  const byOperator = { actor_type: 'operator', actor_id: null, incident_id: null }

  async function rowId(table: string, organizationId: string, name: string): Promise<string> {
    const [row] = await queryAsAdmin<{ id: string }>(
      `select id from ${table} where organization_id = $1 and name = $2`,
      [organizationId, name],
    )
    return row!.id
  }

  function placeIn(organizationId: string): Promise<string> {
    return operator.run(organizationId, (trx) => findPlace(trx, place))
  }

  async function addOperatorIncident(organizationId: string) {
    return createIncident(operator, {
      organizationId,
      environmentId: await placeIn(organizationId),
      title: 'planted title',
      severity: 'sev2',
      from: new Date('2026-12-28T10:00:00Z'),
      to: new Date('2026-12-28T10:30:00Z'),
      actor: OPERATOR,
    })
  }

  test('a new organization, invite and credential', async () => {
    const id = await createOrganization(operator, randomName())
    const email = newEmail()
    const { id: inviteId } = await createInvite(operator, { organizationId: id, email, role: 'admin', createdBy: null })
    const expiresAt = new Date('2030-01-01T00:00:00Z')
    const keys = [
      await createCredential(operator, { organizationId: id, ...place, capabilities: ['logs'], expiresAt }),
      await createCredential(operator, { organizationId: id, ...place, capabilities: ['logs', 'metrics'] }),
      await createCredential(operator, {
        organizationId: id,
        ...place,
        environment: 'staging',
        capabilities: ['deployments'],
      }),
    ]

    const serviceId = await rowId('services', id, 'payment-service')
    const production = await rowId('service_environments', id, 'production')
    const staging = await rowId('service_environments', id, 'staging')
    const credentials = await queryAsAdmin<{ id: string }>(
      'select id from integration_credentials where organization_id = $1 order by id',
      [id],
    )
    const credential = (index: number, environmentId: string, capabilities: string[], expires: string | null) => ({
      action: 'credential.created',
      target_id: credentials[index]!.id,
      details: { serviceId, environmentId, capabilities, expiresAt: expires },
    })
    const entries = await entriesOf(id)
    expect(entries).toEqual(
      [
        { action: 'organization.created', target_id: id, details: {} },
        { action: 'invite.created', target_id: inviteId, details: { role: 'admin', email } },
        {
          action: 'service.created',
          target_id: serviceId,
          details: { name: 'payment-service', environments: ['production'] },
        },
        credential(0, production, ['logs'], expiresAt.toISOString()),
        credential(1, production, ['logs', 'metrics'], null),
        { action: 'environment.created', target_id: staging, details: { serviceId, name: 'staging' } },
        credential(2, staging, ['deployments'], null),
      ].map((entry) => ({ id: expect.any(String) as string, ...byOperator, ...entry })),
    )
    for (const key of keys) expect(JSON.stringify(entries)).not.toContain(key.slice(-43))
  })

  test('a new incident and its investigations, with the status only when it changes', async () => {
    const id = await createOrganization(operator, randomName())
    await createCredential(operator, { organizationId: id, ...place, capabilities: ['logs'] })
    const before = (await entriesOf(id)).length
    const incidentId = await addOperatorIncident(id)
    const input = { organizationId: id, incidentId, actor: OPERATOR, idempotencyKey: null }
    const start = async () => (await startInvestigation(operator, input)).id
    const investigationIds = [await start(), await start()]

    const entries = (await entriesOf(id)).slice(before)
    expect(entries).toEqual(
      [
        { action: 'incident.created', target_id: incidentId, details: { number: 1, severity: 'sev2' } },
        { action: 'investigation.started', target_id: investigationIds[0], details: {} },
        { action: 'incident.status_changed', target_id: incidentId, details: { from: 'open', to: 'investigating' } },
        { action: 'investigation.started', target_id: investigationIds[1], details: {} },
      ].map((entry) => ({ id: expect.any(String) as string, ...byOperator, incident_id: incidentId, ...entry })),
    )
    expect(JSON.stringify(entries)).not.toContain('planted')

    await queryAsAdmin(`update incidents set status = 'closed' where id = $1`, [incidentId])
    await expect(start()).rejects.toThrow('The incident is closed')
    expect(await entriesOf(id)).toHaveLength(before + entries.length)
  })

  test('a member as the actor of an incident and an investigation', async () => {
    const { id, admin } = await addWorkspace()
    await createCredential(operator, { organizationId: id, ...place, capabilities: ['logs'] })
    const actor = { type: 'user', id: admin.id } as const
    const incidentId = await createIncident(operator, {
      organizationId: id,
      environmentId: await placeIn(id),
      title: 'Payment API latency',
      severity: 'sev1',
      from: new Date('2026-12-28T10:00:00Z'),
      to: new Date('2026-12-28T10:30:00Z'),
      actor,
    })
    await startInvestigation(operator, { organizationId: id, incidentId, actor, idempotencyKey: null })
    const entries = (await entriesOf(id)).filter(({ incident_id }) => incident_id === incidentId)
    expect(entries.map(({ actor_type, actor_id }) => [actor_type, actor_id])).toEqual(
      Array(3).fill(['user', admin.id]),
    )
  })

  test('a change that waited for another one has the later time', async () => {
    const id = await createOrganization(operator, randomName())
    await createCredential(operator, { organizationId: id, ...place, capabilities: ['logs'] })
    const input = { organizationId: id, incidentId: await addOperatorIncident(id), actor: OPERATOR, idempotencyKey: null }
    const [firstId, secondId] = await operator.run(id, async (second) => {
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(second)
      // It begins after the second one, and gets the lock before it.
      const { firstId, waiting } = await operator.run(id, async (first) => {
        const { id: firstId } = await insertInvestigation(first, input)
        const waiting = insertInvestigation(second, input)
        const blocked = `select wait_event_type = 'Lock' as blocked from pg_stat_activity where pid = $1`
        await expect.poll(() => queryAsAdmin(blocked, [rows[0]!.pid]), { timeout: 3000 }).toEqual([{ blocked: true }])
        // In an object, because a promise by itself would be awaited before the lock is released.
        return { firstId, waiting }
      })
      return [firstId, (await waiting).id]
    })

    // Compared by the database, because a Date has only milliseconds.
    const started = await queryAsAdmin(
      `select target_id, created_at >= lag(created_at) over (order by id) as in_order from audit_events
       where organization_id = $1 and action = 'investigation.started' order by id`,
      [id],
    )
    expect(started).toEqual([
      { target_id: firstId, in_order: null },
      { target_id: secondId, in_order: true },
    ])
  })

  test('a password reset belongs to no organization, so neither its link nor its use leaves an entry', async () => {
    const { id } = await addWorkspace()
    const { email } = await join(id, 'viewer')
    const token = await createOperatorReset(operatorPool, email)
    await send('post', `password-resets/${token}`, '', { password: 'correct horse battery' }).expect(204)
    expect(await entriesOf(id)).toEqual([])
  })
})

test.each([
  ['API', testUrls.api, 'user'],
  ['worker', testUrls.worker, 'system'],
])('the %s can write no other kind of actor than its own', async (_app, url, own) => {
  const { id, admin } = await addWorkspace()
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(`select set_config('app.org_id', $1, false)`, [id])
    const write = (kind: string) =>
      client.query(
        `insert into audit_events (organization_id, actor_type, actor_id, action, target_id)
         values ($1, $2, $3, 'organization.renamed', $1)`,
        [id, kind, kind === 'user' ? admin.id : null],
      )
    for (const kind of ['user', 'operator', 'system'].filter((name) => name !== own)) {
      await expect(write(kind), kind).rejects.toMatchObject({ code: '42501' })
    }
    await write(own)
  } finally {
    await client.end()
  }
  expect(await entriesOf(id)).toMatchObject([{ actor_type: own }])
})

interface Page {
  events: {
    id: string
    action: string
    createdAt: string
    actor: { type: string; id: string | null; name: string | null; email: string | null }
    targetId: string
    incidentId: string | null
    details: Record<string, unknown>
  }[]
  nextCursor: string | null
}

async function list({ admin }: Workspace, query = ''): Promise<Page> {
  return (await send('get', `audit-events${query}`, admin.cookie).expect(200)).body as Page
}

function rename({ admin }: Workspace, name: string) {
  return send('patch', 'organization', admin.cookie, { name }).expect(200)
}

test('lists the newest first, page by page', async () => {
  const workspace = await addWorkspace()
  for (let index = 0; index < 5; index++) await rename(workspace, `Name ${index}`)
  const expected = (await entriesOf(workspace.id)).map(({ id }) => id).reverse()

  const pages = [await list(workspace, '?limit=2')]
  // Newer than the first page, so it must not move the others.
  await rename(workspace, 'Name 5')
  while (pages.at(-1)!.nextCursor) pages.push(await list(workspace, `?limit=2&cursor=${pages.at(-1)!.nextCursor}`))

  expect(pages.map(({ events }) => events.length)).toEqual([2, 2, 1])
  expect(pages.flatMap(({ events }) => events.map(({ id }) => id))).toEqual(expected)

  const { events, nextCursor } = await list(workspace)
  expect(events).toHaveLength(6)
  expect(nextCursor).toBeNull()
  expect(events[0]).toEqual({
    id: expect.any(String) as string,
    action: 'organization.renamed',
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
    actor: { type: 'user', id: workspace.admin.id, name: workspace.admin.name, email: workspace.admin.email },
    targetId: workspace.id,
    incidentId: null,
    details: {},
  })
})

test('refuses a wrong limit or cursor', async () => {
  const workspace = await addWorkspace()
  for (const [query, field] of [
    ['limit=0', 'limit'],
    ['limit=1&limit=2', 'limit'],
    ['cursor=planted', 'cursor'],
  ] as const) {
    const response = await send('get', `audit-events?${query}`, workspace.admin.cookie).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
    expect(response.text).not.toContain('planted')
  }
})

test('names an actor who has left, and only actors of this organization', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const leaving = await join(workspace.id, 'admin')
  await send('patch', 'organization', leaving.cookie, { name: 'Acme Ltd' }).expect(200)
  await send('delete', `members/${leaving.memberId}`, workspace.admin.cookie).expect(204)
  await rename(other, 'Other Ltd')
  const silent = await join(workspace.id, 'viewer')

  const { events } = await list(workspace)
  expect(events.map(({ action, actor }) => [action, actor.name, actor.email])).toEqual([
    ['member.removed', workspace.admin.name, workspace.admin.email],
    ['organization.renamed', leaving.name, leaving.email],
  ])

  const api = new Client({ connectionString: testUrls.api })
  await api.connect()
  try {
    const find = async () => {
      const ids = [leaving.id, other.admin.id, silent.id]
      return (await api.query('select id, name, email from app.find_actors($1)', [ids])).rows as unknown[]
    }
    // Without a current organization, nobody is found.
    expect(await find()).toEqual([])
    await api.query(`select set_config('app.org_id', $1, false)`, [workspace.id])
    expect(await find()).toEqual([{ id: leaving.id, name: leaving.name, email: leaving.email }])
  } finally {
    await api.end()
  }
})

test('shows the operator without a name', async () => {
  const id = await createOrganization(operator, randomName())
  const { events } = await list({ id, name: '', admin: await join(id, 'admin') })
  expect(events).toMatchObject([
    { action: 'organization.created', actor: { type: 'operator', id: null, name: null, email: null }, targetId: id },
  ])
})

test('another organization’s entries are never listed', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  await rename(other, 'Other Ltd')
  const [foreign] = await entriesOf(other.id)
  expect(await list(workspace)).toEqual({ events: [], nextCursor: null })
  // Not even as the place to continue from: it says nothing about what is there.
  expect(await list(workspace, `?cursor=${foreign!.id}`)).toEqual({ events: [], nextCursor: null })
})
