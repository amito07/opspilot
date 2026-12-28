import { randomBytes } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'

// Fixed to the throwaway test server: these tests set the passwords of server-wide roles.
const adminUrl = 'postgresql://opspilot:opspilot_dev@127.0.0.1:5435/postgres'
const passwords = { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' }
const migrationNames = readdirSync(join(import.meta.dirname, '../../migrations'))
  .filter((file) => file.endsWith('.sql'))
  .map((file) => file.slice(0, -'.sql'.length))
  .sort()

const admin = new Client({ connectionString: adminUrl })
let options: { adminUrl: string; database: string; passwords: typeof passwords }

/** Runs one query as the admin, which bypasses row-level security. */
async function queryAsAdmin<Row extends object>(database: string, sql: string, values: unknown[] = []) {
  const url = new URL(adminUrl)
  url.pathname = database
  const client = new Client({ connectionString: url.toString() })
  await client.connect()
  try {
    return (await client.query<Row>(sql, values)).rows
  } finally {
    await client.end()
  }
}

async function insertOrganization(database: string, name: string) {
  await queryAsAdmin(database, 'insert into organizations (name) values ($1)', [name])
}

async function organizationNames(database: string) {
  const rows = await queryAsAdmin<{ name: string }>(database, 'select name from organizations')
  return rows.map((row) => row.name)
}

beforeAll(async () => {
  await admin.connect()
})

afterAll(async () => {
  await admin.end()
})

beforeEach(() => {
  options = { adminUrl, database: `opspilot_setup_${randomBytes(6).toString('hex')}_test`, passwords }
})

afterEach(async () => {
  await admin.query(`drop database if exists ${escapeIdentifier(options.database)} with (force)`)
})

test('applies migrations once, and running again changes nothing', async () => {
  expect(migrationNames).toContain('0001_organizations')
  expect(await setUpDatabase(options)).toEqual(migrationNames)
  expect(await setUpDatabase(options)).toEqual([])
})

test('keeps existing data when run again', async () => {
  await setUpDatabase(options)
  await insertOrganization(options.database, 'Acme')
  await setUpDatabase(options)
  expect(await organizationNames(options.database)).toEqual(['Acme'])
})

test('app roles have no special powers', async () => {
  await setUpDatabase(options)
  const roles = await admin.query<{ rolname: string }>(`select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
    from pg_roles where rolname in ('opspilot_api', 'opspilot_worker', 'opspilot_migrator')`)
  expect(roles.rows).toHaveLength(3)
  for (const { rolname, ...powers } of roles.rows) {
    expect(Object.values(powers), rolname).toEqual([false, false, false, false])
  }
})

test('app roles belong to no other role', async () => {
  await setUpDatabase(options)
  const { rows } = await admin.query(`select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
    where r.rolname in ('opspilot_api', 'opspilot_worker')`)
  expect(rows).toEqual([])
})

test('refuses to recreate a database whose name does not end in _test', async () => {
  await expect(setUpDatabase({ ...options, database: 'opspilot', recreate: true })).rejects.toThrow(
    'Only a database ending in _test can be recreated',
  )
})

test('rejects a password that would break a connection URL, without printing it', async () => {
  const run = setUpDatabase({ ...options, passwords: { ...passwords, api: 'p@ss/1' } })
  await expect(run).rejects.toThrow('API_DB_PASSWORD may only contain letters, numbers, "-" and "_"')
  await expect(run).rejects.not.toThrow('p@ss/1')
})
