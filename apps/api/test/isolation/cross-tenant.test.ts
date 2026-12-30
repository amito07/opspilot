import { randomBytes } from 'node:crypto'
import { Client, escapeIdentifier } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { setUpDatabase } from '../../src/database/setup.js'
import { testUrls, urlsFor } from '../test-database.js'
import * as checks from './checks.js'
import { type Fixture, fixtures, randomName, type Write } from './fixtures.js'
import { GLOBAL_TABLES } from './protection-rules.js'

const ROLES = ['opspilot_api', 'opspilot_worker'] as const
const tables = Object.entries(fixtures)
const childLinks = tables.flatMap(([table, fixture]) => fixture.parents.map((parent) => [table, parent] as const))

const admin = new Client({ connectionString: testUrls.admin })

beforeAll(async () => {
  await admin.connect()
})

afterAll(async () => {
  await admin.end()
})

async function tenantTableNames(): Promise<string[]> {
  const { rows } = await admin.query<{ name: string }>(
    `select relname as name from pg_class
     where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'f')`,
  )
  return rows.map((row) => row.name).sort()
}

test('every tenant table has a fixture', async () => {
  expect(Object.keys(fixtures).sort()).toEqual(await tenantTableNames())
})

test.each(tables)('the %s fixture names the tables its rows point to', async (table, fixture) => {
  const { rows } = await admin.query<{ name: string }>(
    `select distinct target.relname as name from pg_constraint k join pg_class target on target.oid = k.confrelid
     where k.contype = 'f' and k.conrelid = $1::regclass and target.relname <> 'organizations'
       and target.oid <> all ($2::regclass[])`,
    [table, GLOBAL_TABLES],
  )
  expect([...fixture.parents].sort()).toEqual(rows.map((row) => row.name).sort())
})

describe.each(ROLES)('as %s', (role) => {
  let tenants: checks.Tenants

  beforeAll(async () => {
    tenants = await checks.connectTenants(testUrls, role, fixtures)
  })

  afterAll(async () => {
    await checks.disconnect(tenants)
  })

  describe.each(tables)('%s', (table, fixture) => {
    test('sees only its own rows', () => checks.seesOnlyOwnRows(tenants, table))
    test('sees nothing without an organization', () => checks.seesNothingWithoutOrganization(tenants, table))
    test('cannot update another organization', () => checks.cannotUpdateAnother(tenants, table))
    test('cannot delete another organization', () => checks.cannotDeleteAnother(tenants, table))
    test('an unfiltered update reaches only its own rows', () => checks.unfilteredUpdateStaysInside(tenants, table))
    test('an unfiltered delete reaches only its own rows', () => checks.unfilteredDeleteStaysInside(tenants, table))
    test('cannot insert for another organization', () => checks.cannotInsertForAnother(tenants, table))
    test('has exactly the grants its fixture lists', () => checks.hasListedGrants(tenants, table))
    test('can insert, update and read exactly the columns its fixture lists', () => checks.hasListedColumns(tenants, table))
    const writes = fixture.grants[role].filter((grant): grant is Write => grant !== 'select')
    test.each(writes)('can %s its own row', (write) => checks.canWriteOwnRow(tenants, table, write))
  })

  describe('across organizations', () => {
    test.each(childLinks)('cannot attach a %s row to another organization’s %s', (table, parent) =>
      checks.cannotAttach(tenants, table, parent),
    )
    test.each(tables)('cannot move its own %s row to another organization', (table) =>
      checks.cannotMove(tenants, table),
    )
  })
})

// Each case breaks a database of its own, so the other test files never see the damage.
describe('against a deliberately changed database', () => {
  const SCOPED = 'organization_id = app.current_org_id()'
  let database: string
  let owner: Client
  let tenants: checks.Tenants | undefined

  beforeEach(async () => {
    database = `opspilot_checks_${randomBytes(6).toString('hex')}_test`
    await setUpDatabase({
      adminUrl: testUrls.admin,
      database,
      passwords: { migrator: 'migrator_dev', api: 'api_dev', worker: 'worker_dev' },
    })
    owner = new Client({ connectionString: urlsFor(database).admin })
    await owner.connect()
  })

  afterEach(async () => {
    if (tenants) await checks.disconnect(tenants)
    tenants = undefined
    await owner.end()
    await admin.query(`drop database if exists ${escapeIdentifier(database)} with (force)`)
  })

  /** Replaces the table's policy with a correct one for reading and the given one for writing. */
  const splitPolicy = (table: string, writePolicy: string) => `
    drop policy tenant_isolation on ${table};
    create policy reading on ${table} for select using (${SCOPED});
    create policy writing on ${table} ${writePolicy}`

  function withGrant(table: 'integration_credentials', grant: 'delete'): Record<string, Fixture> {
    const fixture = fixtures[table]!
    const grants = { ...fixture.grants, opspilot_api: [...fixture.grants.opspilot_api, grant] }
    return { ...fixtures, [table]: { ...fixture, grants } }
  }

  test.each([
    {
      name: 'an insert policy open to all',
      table: 'services',
      prepare: '',
      policy: 'for insert with check (true)',
      used: fixtures,
      check: checks.cannotInsertForAnother,
      failure: "expected 1 to be '42501'",
    },
    {
      // The table also limits the kind of actor. That must not be what refuses the row.
      name: 'an insert policy open to all, behind a narrowing one',
      table: 'audit_events',
      prepare: '',
      policy: 'for insert with check (true)',
      used: fixtures,
      check: checks.cannotInsertForAnother,
      failure: "expected 1 to be '42501'",
    },
    {
      name: 'an update policy open to all',
      table: 'services',
      prepare: '',
      policy: 'for update using (true)',
      used: fixtures,
      check: checks.unfilteredUpdateStaysInside,
      failure: 'expected 2 to be 1',
    },
    {
      name: 'a delete policy open to all',
      // No table points to this one, so no foreign key can stop the delete first.
      table: 'integration_credentials',
      prepare: 'grant delete on integration_credentials to opspilot_api',
      policy: 'for delete using (true)',
      used: withGrant('integration_credentials', 'delete'),
      check: checks.unfilteredDeleteStaysInside,
      failure: 'expected 2 to be 1',
    },
  ])('notices $name', async ({ table, prepare, policy, used, check, failure }) => {
    await owner.query(prepare)
    tenants = await checks.connectTenants(urlsFor(database), 'opspilot_api', used)
    // The same check passes first, so the failure below comes from the policy.
    await check(tenants, table)
    await owner.query(splitPolicy(table, policy))
    await expect(check(tenants, table)).rejects.toThrow(failure)
  })

  test('accepts a table the worker has no access to', async () => {
    await owner.query(`
      create table notes (id uuid primary key default uuidv7(), organization_id uuid not null, body text not null);
      alter table notes enable row level security; alter table notes force row level security;
      create policy tenant_isolation on notes using (${SCOPED});
      grant select on notes to opspilot_api`)
    const notes: Fixture = {
      tenantColumn: 'organization_id',
      parents: [],
      row: (organizationId) => ({ organization_id: organizationId, body: randomName() }),
      change: () => ({ body: randomName() }),
      bulkChange: () => ({ body: randomName() }),
      grants: { opspilot_api: ['select'], opspilot_worker: [] },
      insertable: { opspilot_api: [], opspilot_worker: [] },
      updatable: { opspilot_api: [], opspilot_worker: [] },
    }
    tenants = await checks.connectTenants(urlsFor(database), 'opspilot_worker', { ...fixtures, notes })
    await checks.seesOnlyOwnRows(tenants, 'notes')
    await checks.seesNothingWithoutOrganization(tenants, 'notes')
  })
})
