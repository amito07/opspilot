import { randomBytes } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client, escapeIdentifier, Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { configureApp } from '../../src/http/configure-app.js'
import { TelemetryDays } from '../../src/ingestion/telemetry-days.js'
import { createCredential } from '../../src/operator/operator.js'
import { createOrganization, type Organization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { captureOutput, startApp } from '../test-app.js'
import { testUrls, urlsFor } from '../test-database.js'

// Every test creates and drops days, so each has a database of its own: a copy of one that was set up once.
const database = () => `opspilot_days_${randomBytes(6).toString('hex')}_test`
const passwords = { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' }
const DROP = 'select app.drop_expired_telemetry() as count'
const CREATE = 'select app.create_telemetry_days() as count'
const TODAY = `date_trunc('day', now() at time zone 'UTC')::date`

const template = database()
const server = new Client({ connectionString: testUrls.admin })
let name: string
let urls: ReturnType<typeof urlsFor>
let admin: Client
let api: Client
let org: Organization
let apps: NestExpressApplication[]

const setUp = (retentionDays?: number, of = name) =>
  setUpDatabase({ adminUrl: testUrls.admin, database: of, passwords, retentionDays })

beforeAll(async () => {
  await server.connect()
  await setUp(undefined, template)
})

afterAll(async () => {
  await server.query(`drop database if exists ${escapeIdentifier(template)} with (force)`)
  await server.end()
})

beforeEach(async () => {
  name = database()
  urls = urlsFor(name)
  apps = []
  await server.query(`create database ${escapeIdentifier(name)} template ${escapeIdentifier(template)}`)
  admin = new Client({ connectionString: urls.admin })
  api = new Client({ connectionString: urls.api })
  await admin.connect()
  await api.connect()
  org = await createOrganization(admin, fixtures)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(apps.map((app) => app.close()))
  await admin.end()
  await api.end()
  await server.query(`drop database if exists ${escapeIdentifier(name)} with (force)`)
})

async function start() {
  const started = await startApp(configureApp, [], { databaseUrl: urls.api })
  apps.push(started.app)
  return started
}

async function count(client: Client, statement: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(statement)
  return Number(rows[0]!.count)
}

const DAY_TABLES = `select parent.relname as table, to_char(to_date(right(c.relname, 8), 'YYYYMMDD') - ${TODAY}, 'FM999') as day
  from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class parent on parent.oid = i.inhparent
  where c.relkind = 'r' order by parent.relname, c.relname`

/** For each table, its days as their distance from today. */
async function days(): Promise<Record<string, number[]>> {
  const { rows } = await admin.query<{ table: string; day: string }>(DAY_TABLES)
  const found: Record<string, number[]> = {}
  for (const { table, day } of rows) (found[table] ??= []).push(Number(day))
  return found
}

/** One log at noon of the day that many days ago. */
async function addOldLog(daysAgo: number): Promise<string> {
  await admin.query(`select telemetry.create_day(${TODAY} - $1::int)`, [daysAgo])
  const { rows } = await admin.query<{ id: string }>(
    `insert into application_logs (organization_id, service_id, environment_id, timestamp, severity, message)
     values ($1, $2, $3, (${TODAY} - $4::int + time '12:00') at time zone 'UTC', 'ERROR', 'old') returning id`,
    [org.id, org.rows.services, org.rows.service_environments, daysAgo],
  )
  return rows[0]!.id
}

async function keptLogs(): Promise<string[]> {
  const { rows } = await admin.query<{ id: string }>(`select id from application_logs where message = 'old'`)
  return rows.map(({ id }) => id).sort()
}

test('creates yesterday to 7 days ahead', async () => {
  const expected = [-1, 0, 1, 2, 3, 4, 5, 6, 7]
  const found = await days()
  expect(Object.keys(found)).toEqual(expect.arrayContaining(['application_logs', 'metric_samples']))
  for (const [table, ofTable] of Object.entries(found)) expect(ofTable, table).toEqual(expected)
  expect(await count(api, CREATE)).toBe(0)

  const tables = Object.keys(found).length
  await admin.query(`drop table ${await dayTable('application_logs', 7)}, ${await dayTable('metric_samples', 7)}`)
  expect(await count(api, CREATE)).toBe(2)
  expect(Object.keys(await days())).toHaveLength(tables)
  expect((await days()).application_logs).toEqual(expected)
})

async function dayTable(table: string, ahead: number): Promise<string> {
  const { rows } = await admin.query<{ name: string }>(
    `select 'telemetry.' || $1 || to_char(${TODAY} + $2::int, '"_"YYYYMMDD') as name`,
    [table, ahead],
  )
  return rows[0]!.name
}

test('a day is a UTC day, whatever the time zone of the session', async () => {
  await api.query(`set timezone = 'Pacific/Kiritimati'`)
  await admin.query(`set timezone = 'Pacific/Kiritimati'`)
  await admin.query('select telemetry.create_day($1)', ['2026-03-08'])
  const { rows } = await admin.query<{ bound: string }>(
    `set timezone = 'UTC'; select pg_get_expr(relpartbound, oid) as bound from pg_class
     where oid = 'telemetry.application_logs_20260308'::regclass`,
  ).then((results) => (results as unknown as { rows: { bound: string }[] }[])[1]!)
  expect(rows[0]!.bound).toBe(`FOR VALUES FROM ('2026-03-08 00:00:00+00') TO ('2026-03-09 00:00:00+00')`)
})

test('drops a day 14 days after it ended', async () => {
  const ids = new Map<number, string>()
  for (const daysAgo of [13, 14, 15, 16]) ids.set(daysAgo, await addOldLog(daysAgo))
  // The day 14 days ago ended 13 days ago. The one before it ended exactly 14 days before today began.
  expect(await count(api, DROP)).toBe(2 * Object.keys(await days()).length)
  expect(await keptLogs()).toEqual([ids.get(13)!, ids.get(14)!].sort())
  expect(await count(api, DROP)).toBe(0)
})

test('keeps incidents, evidence and reports', async () => {
  const logId = await addOldLog(30)
  await admin.query('update investigation_evidence set source_ids = $1', [[logId]])
  expect(await count(api, DROP)).toBeGreaterThan(0)
  for (const table of ['incidents', 'investigations', 'investigation_reports', 'investigation_evidence', 'audit_events']) {
    expect(await count(admin, `select count(*) from ${table}`), table).toBe(1)
  }
  expect(await keptLogs()).toEqual([])
})

test('uses the retention from setup', async () => {
  const ids = [await addOldLog(5), await addOldLog(2)]
  expect(await count(api, DROP)).toBe(0)
  await setUp(3)
  expect(await count(api, DROP)).toBeGreaterThan(0)
  expect(await keptLogs()).toEqual([ids[1]])
  await setUp()
  expect(await count(admin, 'select telemetry.retention_days() as count')).toBe(14)
})

test.each([0, 1, 91, 1.5, Number('x')])('refuses a retention of %s', async (retentionDays) => {
  await expect(setUp(retentionDays)).rejects.toThrow('TELEMETRY_RETENTION_DAYS must be 2-90')
})

test('an app role can neither reach the days nor change them', async () => {
  const worker = new Client({ connectionString: urls.worker })
  await worker.connect()
  try {
    for (const client of [api, worker]) {
      for (const statement of [
        `select telemetry.create_day('2026-01-01')`,
        'select telemetry.retention_days()',
        `select * from ${await dayTable('application_logs', 0)}`,
        `drop table ${await dayTable('application_logs', 0)}`,
        'create function telemetry.retention_days_2() returns integer language sql return 1',
      ]) {
        await expect(client.query(statement), statement).rejects.toMatchObject({ code: '42501' })
      }
    }
    await expect(worker.query(CREATE)).rejects.toMatchObject({ code: '42501' })
    await expect(worker.query(DROP)).rejects.toMatchObject({ code: '42501' })
  } finally {
    await worker.end()
  }
})

describe('the running API', () => {
  const batch = () => ({
    records: [{ timestamp: new Date().toISOString(), severity: 'error', message: 'pool exhausted' }],
  })

  async function newKey(): Promise<string> {
    const pool = new Pool({ connectionString: urls.migrator })
    try {
      return await createCredential(new TenantDatabase(pool), {
        organizationId: org.id,
        service: 'payment-service',
        environment: 'production',
        capabilities: ['logs'],
      })
    } finally {
      await pool.end()
    }
  }

  test('stores a batch when no day existed before it started', async () => {
    const key = await newKey()
    const { rows } = await admin.query<{ name: string }>(
      `select 'telemetry.' || relname as name from pg_class where relnamespace = 'telemetry'::regnamespace and relkind = 'r'`,
    )
    await admin.query(`drop table ${rows.map((row) => row.name).join(', ')}`)
    const { http } = await start()
    await http.post('/v1/ingestion/logs').set('Authorization', `Bearer ${key}`).send(batch()).expect(202)
  })

  test('removes expired days when it starts', async () => {
    await addOldLog(20)
    await start()
    expect(await keptLogs()).toEqual([])
  })

  test('gives up on a table that is in use, and does not hold up a batch for long', async () => {
    const key = await newKey()
    const { app, http } = await start()
    await addOldLog(20)
    await admin.query('begin')
    await admin.query('select count(*) from application_logs') // like an investigation that reads for long

    const output = captureOutput()
    const started = performance.now()
    const updating = app.get(TelemetryDays).update()
    await new Promise((resolve) => setTimeout(resolve, 300)) // the update waits now, and the batch behind it
    await http.post('/v1/ingestion/logs').set('Authorization', `Bearer ${key}`).send(batch()).expect(202)
    expect(await updating).toBe(false)
    expect(performance.now() - started).toBeLessThan(4000)
    expect(output.text()).toContain('Updating the days of telemetry failed: 55P03')

    await admin.query('commit')
    expect(await app.get(TelemetryDays).update()).toBe(true)
    expect(await keptLogs()).toEqual([])
  })

  test('many batches at once survive a removal that has to wait', async () => {
    const key = await newKey()
    const { app, http } = await start()
    await addOldLog(20)
    await admin.query('begin')
    await admin.query('select count(*) from application_logs')
    const updating = app.get(TelemetryDays).update()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const answers = await Promise.all(
      Array.from({ length: 30 }, () =>
        http.post('/v1/ingestion/logs').set('Authorization', `Bearer ${key}`).send(batch()),
      ),
    )
    await updating
    await admin.query('commit')
    expect(answers.map(({ status }) => status)).toEqual(Array.from({ length: 30 }, () => 202))
  })

  test('two updates at once do not fail', async () => {
    const { app } = await start()
    const other = await start()
    for (const daysAgo of [20, 21, 22]) await addOldLog(daysAgo)
    const updates = [app, other.app, app, other.app].map((each) => each.get(TelemetryDays).update())
    expect(await Promise.all(updates)).toEqual([true, true, true, true])
    expect(await keptLogs()).toEqual([])
  })
})
