import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { ensureRoles } from '../../src/database/roles.js'
import { SETUP_LOCK_ID } from '../../src/database/setup.js'
import { urlsFor } from '../test-database.js'

const MIGRATIONS = join(import.meta.dirname, '../../migrations')
const name = `opspilot_upgrade_${randomBytes(6).toString('hex')}_test`
const urls = urlsFor(name)
const server = new Client({ connectionString: urlsFor('postgres').admin })
const admin = new Client({ connectionString: urls.admin })
const migrator = new Client({ connectionString: urls.migrator })

/** Runs each file as the migration command does: as the owner, in one transaction. */
async function migrate(isWanted: (file: string) => boolean) {
  for (const file of readdirSync(MIGRATIONS).filter((each) => each.endsWith('.sql') && isWanted(each)).sort()) {
    await migrator.query(`begin; ${readFileSync(join(MIGRATIONS, file), 'utf8')}; commit`)
  }
}

beforeAll(async () => {
  await server.connect()
  await server.query(`create database ${escapeIdentifier(name)}`)
  await admin.connect()
  // As in setup, because the roles belong to the whole server and other tests set them at the same time.
  await server.query('select pg_advisory_lock($1)', [SETUP_LOCK_ID])
  await ensureRoles(admin, name, { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' })
  await server.query('select pg_advisory_unlock($1)', [SETUP_LOCK_ID])
  await migrator.connect()
})

afterAll(async () => {
  await Promise.all([admin.end(), migrator.end()])
  await server.query(`drop database if exists ${escapeIdentifier(name)} with (force)`)
  await server.end()
})

test('moves every row of an existing database into its day', async () => {
  await migrate((file) => file < '0014')
  // Two organizations, three days, and every record twice, as repeats were stored until now.
  await admin.query(`
    with org as (insert into organizations (name) values ('a'), ('b') returning id),
      service as (insert into services (organization_id, name) select id, 'pay' from org returning id, organization_id),
      env as (insert into service_environments (organization_id, service_id, name)
        select organization_id, id, 'prod' from service returning *),
      place as (select organization_id, service_id, id, timestamp from env,
        unnest(array['2026-12-01 23:59:59.999+00', '2026-12-02 00:00+00', now()]::timestamptz[]) timestamp,
        generate_series(1, 2)),
      logs as (insert into application_logs (organization_id, service_id, environment_id, timestamp, severity, message,
          trace_id, span_id, attributes)
        select *, 'ERROR', 'full', 'trace', 'span', '{"http.route": "/pay"}' from place)
    insert into metric_samples (organization_id, service_id, environment_id, timestamp, name, type, value, unit, attributes)
      select *, 'pool.used', 'gauge', 0.1, 'ms', '{"error.type": "x"}' from place`)

  const contents = async (table: string) =>
    (await admin.query<{ row: object }>(`select to_jsonb(t) - 'record_key' as row from ${table} t order by id`)).rows
  const before = [await contents('application_logs'), await contents('metric_samples')]
  expect(before.map((rows) => rows.length)).toEqual([12, 12])

  await migrate((file) => file.startsWith('0014'))
  expect([await contents('application_logs'), await contents('metric_samples')]).toEqual(before)
  const { rows } = await admin.query<{ tables: string[] }>(
    `select array_agg(distinct tableoid::regclass::text order by tableoid::regclass::text) as tables from application_logs
     where timestamp < '2026-12-10'`,
  )
  expect(rows[0]!.tables).toEqual(['telemetry.application_logs_20261201', 'telemetry.application_logs_20261202'])
})

// Goes on with the database of the test before.
test('makes a job whose worker was lost claimable again, and leaves the others as they are', async () => {
  await migrate((file) => file >= '0015' && file < '0020')
  const statuses = ['queued', 'running', 'succeeded', 'failed']
  await admin.query(
    `with env as (select * from service_environments limit 1),
      incident as (insert into incidents (organization_id, number, service_id, environment_id, title, severity, window_start, window_end)
        select organization_id, 1, service_id, id, 'Slow', 'sev2', now() - interval '1 hour', now() from env returning *),
      investigation as (insert into investigations (organization_id, incident_id)
        select organization_id, id from incident, generate_series(1, 4) returning *),
      numbered as (select *, row_number() over (order by id) as position from investigation)
    insert into jobs (organization_id, investigation_id, status, created_at)
      select organization_id, id, ($1::text[])[position], now() - position * interval '1 minute' from numbered`,
    [statuses],
  )
  await migrate((file) => file.startsWith('0020'))

  const jobs = () => admin.query('select status, attempts, lease_token is not null as held from jobs order by created_at desc')
  expect((await jobs()).rows).toEqual([
    { status: 'queued', attempts: 0, held: false },
    { status: 'running', attempts: 1, held: true },
    { status: 'succeeded', attempts: 0, held: false },
    { status: 'failed', attempts: 0, held: false },
  ])
  const claims: { attempt: number }[] = []
  for (let turn = 0; turn < 3; turn++) {
    claims.push(...(await admin.query<{ attempt: number }>('select attempt from app.claim_job()')).rows)
  }
  expect(claims).toEqual([{ attempt: 2 }, { attempt: 1 }])
})
