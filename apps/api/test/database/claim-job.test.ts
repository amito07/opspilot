import { randomBytes } from 'node:crypto'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'
import { createOrganization, type Organization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { testUrls, urlsFor } from '../test-database.js'

interface Job {
  job_id: string
  organization_id: string
  investigation_id: string
}

// Claiming looks across organizations, so these tests need a database that no other test writes to.
const database = `opspilot_claims_${randomBytes(6).toString('hex')}_test`
const urls = urlsFor(database)
const server = new Client({ connectionString: testUrls.admin })
const admin = new Client({ connectionString: urls.admin })
const worker = new Client({ connectionString: urls.worker })
let a: Organization
let b: Organization

beforeAll(async () => {
  await server.connect()
  await setUpDatabase({
    adminUrl: testUrls.admin,
    database,
    passwords: { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' },
  })
  await admin.connect()
  await worker.connect()
  a = await createOrganization(admin, fixtures)
  b = await createOrganization(admin, fixtures)
})

afterAll(async () => {
  await worker.end()
  await admin.end()
  await server.query(`drop database if exists ${escapeIdentifier(database)} with (force)`)
  await server.end()
})

beforeEach(async () => {
  // Leaves the finished job that each organization starts with.
  await admin.query(`delete from jobs where status <> 'succeeded'`)
})

async function queueJob(organization: Organization, createdAt = new Date()): Promise<Job> {
  const { rows } = await admin.query<Job>(
    `with investigation as (
       insert into investigations (organization_id, incident_id) values ($1, $2) returning organization_id, id
     )
     insert into jobs (organization_id, investigation_id, created_at)
     select organization_id, id, $3 from investigation
     returning id as job_id, organization_id, investigation_id`,
    [organization.id, organization.rows.incidents, createdAt],
  )
  return rows[0]!
}

async function claim(client = worker): Promise<Job[]> {
  return (await client.query<Job>('select * from app.claim_job()')).rows
}

test('claims the oldest queued job and marks it running', async () => {
  const newer = await queueJob(a, new Date('2026-01-02'))
  const older = await queueJob(b, new Date('2026-01-01'))
  expect(await claim()).toEqual([older])
  const { rows } = await admin.query(
    'select id, status, started_at is not null as started from jobs where id = any($1) order by created_at',
    [[older.job_id, newer.job_id]],
  )
  expect(rows).toEqual([
    { id: older.job_id, status: 'running', started: true },
    { id: newer.job_id, status: 'queued', started: false },
  ])
})

test('returns no row when nothing is queued', async () => {
  expect(await claim()).toEqual([])
})

test('gives 20 simultaneous claims 20 different jobs', async () => {
  const queued: Job[] = []
  for (let index = 0; index < 20; index++) queued.push(await queueJob(index % 2 ? a : b))
  const workers = queued.map(() => new Client({ connectionString: urls.worker }))
  try {
    await Promise.all(workers.map((client) => client.connect()))
    const claimed = (await Promise.all(workers.map((client) => claim(client)))).flat()
    const byId = (left: Job, right: Job) => left.job_id.localeCompare(right.job_id)
    expect(claimed.sort(byId)).toEqual(queued.sort(byId))
  } finally {
    await Promise.all(workers.map((client) => client.end()))
  }
})

test('skips a job that another transaction holds', async () => {
  const held = await queueJob(a, new Date('2026-01-01'))
  const free = await queueJob(a, new Date('2026-01-02'))
  await admin.query('begin')
  try {
    await admin.query('select from jobs where id = $1 for update', [held.job_id])
    expect(await claim()).toEqual([free])
    expect(await claim()).toEqual([])
  } finally {
    await admin.query('rollback')
  }
})

test('the API role cannot claim', async () => {
  const api = new Client({ connectionString: urls.api })
  await api.connect()
  try {
    await expect(claim(api)).rejects.toMatchObject({ code: '42501' })
  } finally {
    await api.end()
  }
})

test('the migrator role cannot change a queued job of another organization', async () => {
  const job = await queueJob(b)
  const migrator = new Client({ connectionString: urls.migrator })
  await migrator.connect()
  try {
    await migrator.query(`select set_config('app.org_id', $1, false)`, [a.id])
    // The update may be refused or may skip the row. What matters is that the job stays as it was.
    await migrator.query(`update jobs set status = 'failed'`).catch((error: unknown) => {
      expect(error).toMatchObject({ code: '42501' })
    })
  } finally {
    await migrator.end()
  }
  const { rows } = await admin.query('select status from jobs where id = $1', [job.job_id])
  expect(rows).toEqual([{ status: 'queued' }])
})
