import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { OPERATOR } from '../../src/audit/audit.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { createIncident, findPlace, startInvestigation } from '../../src/incidents/incidents.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { randomName } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

const admin = new Client({ connectionString: testUrls.admin })
const pool = new Pool({ connectionString: testUrls.migrator })
const tenants = new TenantDatabase(pool)
let organizationId: string

beforeAll(async () => {
  await admin.connect()
})

afterAll(async () => {
  await Promise.all([admin.end(), pool.end()])
})

beforeEach(async () => {
  organizationId = await newOrganization()
})

async function newOrganization(): Promise<string> {
  const id = await createOrganization(tenants, randomName())
  await createCredential(tenants, {
    organizationId: id,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['logs'],
  })
  return id
}

type Input = Parameters<typeof createIncident>[1] & Parameters<typeof findPlace>[1]

/** Finds the environment by its names first, as the operator command does. */
async function newIncident(changes: Partial<Input> = {}): Promise<string> {
  const { service, environment, ...input }: Omit<Input, 'environmentId'> = {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    title: 'Payment API latency',
    severity: 'sev2',
    from: new Date('2026-12-28T10:00:00Z'),
    to: new Date('2026-12-28T10:30:00Z'),
    actor: OPERATOR,
    ...changes,
  }
  const environmentId = await tenants.run(input.organizationId, (trx) => findPlace(trx, { service, environment }))
  return createIncident(tenants, { ...input, environmentId })
}

async function rowsOf(table: 'incidents' | 'investigations' | 'jobs') {
  const { rows } = await admin.query<Record<string, unknown>>(`select * from ${table} where organization_id = $1`, [
    organizationId,
  ])
  return rows
}

test('stores an incident for an existing service and environment', async () => {
  const id = await newIncident()
  const { rows } = await admin.query(
    `select i.id, s.name as service, e.name as environment, i.title, i.severity, i.status, i.window_start, i.window_end
     from incidents i join services s on s.id = i.service_id join service_environments e on e.id = i.environment_id
     where i.organization_id = $1`,
    [organizationId],
  )
  expect(rows).toEqual([
    {
      id,
      service: 'payment-service',
      environment: 'production',
      title: 'Payment API latency',
      severity: 'sev2',
      status: 'open',
      window_start: new Date('2026-12-28T10:00:00Z'),
      window_end: new Date('2026-12-28T10:30:00Z'),
    },
  ])
})

test('numbers incidents from 1 in each organization', async () => {
  for (let count = 0; count < 3; count++) await newIncident()
  const other = await newOrganization()
  await newIncident({ organizationId: other })
  const numbersOf = async (id: string) =>
    (await admin.query<{ number: number }>('select number from incidents where organization_id = $1 order by id', [id]))
      .rows
  expect(await numbersOf(organizationId)).toEqual([{ number: 1 }, { number: 2 }, { number: 3 }])
  expect(await numbersOf(other)).toEqual([{ number: 1 }])
})

const PLACE = 'The organization has no service with that name and environment'
const WINDOW = 'The window must end after it starts and last at most 6 hours'
const TITLE = 'The title must be 1 to 200 characters'

test.each<[string, Partial<Input>, string]>([
  ['an unknown service', { service: 'other-service' }, PLACE],
  ['an unknown environment', { environment: 'staging' }, PLACE],
  ['a window over 6 hours', { to: new Date('2026-12-28T16:00:00.001Z') }, WINDOW],
  ['a window that ends before it starts', { to: new Date('2026-12-28T09:59:59Z') }, WINDOW],
  ['an empty window', { to: new Date('2026-12-28T10:00:00Z') }, WINDOW],
  ['a time that is not one', { to: new Date(NaN) }, WINDOW],
  ['a blank title', { title: ' \t ' }, TITLE],
  ['a title of invisible characters', { title: '\u200b \u200b' }, TITLE],
  ['a title of 201 characters', { title: 'x'.repeat(201) }, TITLE],
])('refuses %s', async (_name, changes, message) => {
  await expect(newIncident(changes)).rejects.toThrow(message)
  expect(await rowsOf('incidents')).toEqual([])
})

test('refuses a service of another organization', async () => {
  const other = await createOrganization(tenants, randomName())
  await expect(newIncident({ organizationId: other })).rejects.toThrow(PLACE)
})

// By the database's clock, because that is what the check uses.
async function windowEndingIn(seconds: number): Promise<Pick<Input, 'from' | 'to'>> {
  const { rows } = await admin.query<{ from: Date; to: Date }>(
    `select now() + make_interval(secs => $1) - interval '1 hour' as from, now() + make_interval(secs => $1) as to`,
    [seconds],
  )
  return rows[0]!
}

test.each([70, 50 * 60])('refuses a window that ends in %i seconds', async (seconds) => {
  await expect(newIncident(await windowEndingIn(seconds))).rejects.toThrow(
    'The window must not end in the future. For an ongoing incident, use the current time as the end',
  )
  expect(await rowsOf('incidents')).toEqual([])
})

test.each([0, 50])('accepts a window that ends in %i seconds', async (seconds) => {
  await newIncident(await windowEndingIn(seconds))
  expect(await rowsOf('incidents')).toHaveLength(1)
})

test('accepts a window of exactly 6 hours', async () => {
  await newIncident({ to: new Date('2026-12-28T16:00:00Z') })
  expect(await rowsOf('incidents')).toHaveLength(1)
})

test('trims the title and counts characters as the database does', async () => {
  await newIncident({ title: `  ${'😀'.repeat(200)}  ` })
  expect(await rowsOf('incidents')).toMatchObject([{ title: '😀'.repeat(200) }])
})

test('scrubs the title', async () => {
  await newIncident({ title: 'login failed, password=hunter2' })
  const [incident] = await rowsOf('incidents')
  expect(incident!.title).toMatch(/^login failed, password=/)
  expect(incident!.title).not.toContain('hunter2')
})

/** Without a key, as the operator command starts one. */
const byOperator = () => ({ organizationId, actor: OPERATOR, idempotencyKey: null })

test('creates the investigation and its job together', async () => {
  const incidentId = await newIncident()
  const { id, isNew } = await startInvestigation(tenants, { ...byOperator(), incidentId })
  expect(isNew).toBe(true)
  expect(await rowsOf('investigations')).toMatchObject([
    { id, incident_id: incidentId, status: 'queued', idempotency_key: null },
  ])
  expect(await rowsOf('jobs')).toMatchObject([{ investigation_id: id, status: 'queued' }])
  expect(await rowsOf('incidents')).toMatchObject([{ status: 'investigating' }])
})

test('leaves neither behind when one of them fails', async () => {
  const incidentId = await newIncident()
  // On this one connection, a temporary jobs table that accepts no row hides the real one. No other test sees it.
  const broken = new Pool({ connectionString: testUrls.admin, max: 1 })
  try {
    await broken.query('create temporary table jobs (organization_id uuid, investigation_id uuid, check (false))')
    await broken.query('grant insert on pg_temp.jobs to opspilot_migrator')
    await broken.query('set role opspilot_migrator')
    const start = startInvestigation(new TenantDatabase(broken), { ...byOperator(), incidentId })
    await expect(start).rejects.toMatchObject({ code: '23514', table: 'jobs' })
  } finally {
    await broken.end()
  }
  expect(await rowsOf('investigations')).toEqual([])
  expect(await rowsOf('jobs')).toEqual([])
  expect(await rowsOf('incidents')).toMatchObject([{ status: 'open' }])
})

test.each(['investigating', 'resolved'])('investigates an incident that is %s', async (status) => {
  const incidentId = await newIncident()
  await admin.query('update incidents set status = $1 where id = $2', [status, incidentId])
  await startInvestigation(tenants, { ...byOperator(), incidentId })
  expect(await rowsOf('incidents')).toMatchObject([{ status: 'investigating' }])
  expect(await rowsOf('jobs')).toHaveLength(1)
})

test('starts another investigation each time without a key', async () => {
  const incidentId = await newIncident()
  const started = [1, 2].map(() => startInvestigation(tenants, { ...byOperator(), incidentId }))
  const [first, second] = await Promise.all(started)
  expect(first!.id).not.toBe(second!.id)
  expect(await rowsOf('investigations')).toHaveLength(2)
})

test('refuses a closed incident', async () => {
  const incidentId = await newIncident()
  await admin.query(`update incidents set status = 'closed' where id = $1`, [incidentId])
  await expect(startInvestigation(tenants, { ...byOperator(), incidentId })).rejects.toThrow('The incident is closed')
  expect(await rowsOf('investigations')).toEqual([])
  expect(await rowsOf('incidents')).toMatchObject([{ status: 'closed' }])
})

test('cannot start an investigation on another organization’s incident', async () => {
  const incidentId = await newIncident()
  const other = await newOrganization()
  for (const id of [incidentId, randomUUID()]) {
    await expect(startInvestigation(tenants, { ...byOperator(), organizationId: other, incidentId: id })).rejects.toThrow(
      'No incident has that ID',
    )
  }
  expect(await rowsOf('investigations')).toEqual([])
  expect(await rowsOf('incidents')).toMatchObject([{ status: 'open' }])
})
