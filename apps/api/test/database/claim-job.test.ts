import { randomBytes } from 'node:crypto'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'
import { createOrganization, type Organization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { testUrls, urlsFor } from '../test-database.js'

interface Job {
  organization_id: string
  investigation_id: string
}

interface Claim extends Job {
  lease_token: string
  attempt: number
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
     returning organization_id, investigation_id`,
    [organization.id, organization.rows.incidents, createdAt],
  )
  return rows[0]!
}

async function claim(client = worker): Promise<Claim[]> {
  return (await client.query<Claim>('select * from app.claim_job()')).rows
}

const first = (job: Job): Claim => ({ ...job, lease_token: expect.any(String) as string, attempt: 1 })
const change = (job: Job, assignment: string) =>
  admin.query(`update jobs set ${assignment} where investigation_id = $1`, [job.investigation_id])
const expire = (job: Job) => change(job, 'lease_expires_at = now()')

/** Runs this many claims at the same moment, each on its own connection. */
async function claimAtOnce(count: number): Promise<Claim[]> {
  const workers = Array.from({ length: count }, () => new Client({ connectionString: urls.worker }))
  try {
    await Promise.all(workers.map((client) => client.connect()))
    return (await Promise.all(workers.map((client) => claim(client)))).flat()
  } finally {
    await Promise.all(workers.map((client) => client.end()))
  }
}

test('claims the oldest queued job and marks it running', async () => {
  const newer = await queueJob(a, new Date('2026-01-02'))
  const older = await queueJob(b, new Date('2026-01-01'))
  expect(await claim()).toEqual([first(older)])
  const { rows } = await admin.query(
    `select investigation_id as id, status, started_at is not null as started, attempts,
       round(extract(epoch from lease_expires_at - now()))::int between 55 and 60 as "isHeld"
     from jobs where investigation_id = any($1) order by created_at`,
    [[older.investigation_id, newer.investigation_id]],
  )
  expect(rows).toEqual([
    { id: older.investigation_id, status: 'running', started: true, attempts: 1, isHeld: true },
    { id: newer.investigation_id, status: 'queued', started: false, attempts: 0, isHeld: null },
  ])
})

test('returns no row when nothing is queued', async () => {
  expect(await claim()).toEqual([])
})

test('gives simultaneous claims different jobs', async () => {
  const organizations: Organization[] = []
  for (let index = 0; index < 5; index++) organizations.push(await createOrganization(admin, fixtures))
  const queued: Job[] = []
  for (const organization of [...organizations, ...organizations]) queued.push(await queueJob(organization))
  const ids = (jobs: Job[]) => jobs.map((job) => job.investigation_id).sort()
  expect(ids(await claimAtOnce(20))).toEqual(ids(queued))
})

test('at most two jobs of an organization run at once', async () => {
  for (let index = 0; index < 5; index++) await queueJob(a)
  const claimed = await claimAtOnce(10)
  expect(claimed).toHaveLength(2)
  const other = await queueJob(b)
  expect(await claim()).toEqual([first(other)])
  expect(await claim()).toEqual([])

  // A lost one does not count, and is the oldest.
  await expire(claimed[0]!)
  const again = await claim()
  expect(again).toMatchObject([{ investigation_id: claimed[0]!.investigation_id, attempt: 2 }])
  expect(await claim()).toEqual([])
  await change(claimed[1]!, `status = 'succeeded', lease_token = null, lease_expires_at = null`)
  expect(await claim()).toHaveLength(1)
})

test('takes over a job only when its lease has run out', async () => {
  const job = await queueJob(a)
  const [claimed] = await claim()
  expect(await claim()).toEqual([])
  await expire(job)
  const [again] = await claim()
  expect(again).toEqual({ ...first(job), attempt: 2 })
  expect(again!.lease_token).not.toBe(claimed!.lease_token)
  expect(await claim()).toEqual([])
})

test('leaves a job alone that is to run later', async () => {
  const later = await queueJob(a, new Date('2026-01-01'))
  const now = await queueJob(a)
  await change(later, `run_after = now() + interval '1 minute'`)
  expect(await claim()).toEqual([first(now)])
  expect(await claim()).toEqual([])
  await change(later, 'run_after = now()')
  expect(await claim()).toEqual([first(later)])
})

test('never claims a cancelled job', async () => {
  const job = await queueJob(a)
  await admin.query('begin')
  try {
    await admin.query(`select set_config('app.org_id', $1, true)`, [a.id])
    await admin.query('select app.cancel_investigation($1)', [job.investigation_id])
  } finally {
    await admin.query('commit')
  }
  expect(await claim()).toEqual([])
})

test('the API role can cancel only with the function', async () => {
  const api = new Client({ connectionString: urls.api })
  await api.connect()
  try {
    for (const table of ['jobs', 'investigations']) {
      await expect(api.query(`update ${table} set status = 'cancelled'`)).rejects.toMatchObject({ code: '42501' })
    }
    await expect(worker.query('select app.cancel_investigation($1)', [a.id])).rejects.toMatchObject({ code: '42501' })
  } finally {
    await api.end()
  }
})

test('a job has a lease exactly while it runs', async () => {
  const job = await queueJob(a)
  await expect(change(job, `status = 'running'`)).rejects.toMatchObject({ code: '23514' })
  await claim()
  await expect(change(job, `status = 'failed'`)).rejects.toMatchObject({ code: '23514' })
})

test('a claim shows the worker nothing else of the organization', async () => {
  await queueJob(a)
  expect(await claim()).toHaveLength(1)
  expect((await worker.query('select from jobs')).rowCount).toBe(0)
})

test('skips a job that another transaction holds', async () => {
  const held = await queueJob(a, new Date('2026-01-01'))
  const free = await queueJob(a, new Date('2026-01-02'))
  await admin.query('begin')
  try {
    await admin.query('select from jobs where investigation_id = $1 for update', [held.investigation_id])
    expect(await claim()).toEqual([first(free)])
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
  const { rows } = await admin.query('select status from jobs where investigation_id = $1', [job.investigation_id])
  expect(rows).toEqual([{ status: 'queued' }])
})
