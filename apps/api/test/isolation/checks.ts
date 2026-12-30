import { randomUUID } from 'node:crypto'
import { Client, DatabaseError, escapeIdentifier } from 'pg'
import { expect } from 'vitest'
import type { urlsFor } from '../test-database.js'
import { type Fixture, type Grant, randomName, type Role, type Write } from './fixtures.js'

// The cross-tenant checks. They live apart from the tests so that they can also be run against a
// deliberately broken database, to show that they notice.

export interface Organization {
  id: string
  /** The id of its row in each tenant table, and of its account as `user`. */
  rows: Record<string, string>
}

interface Statement {
  text: string
  values: unknown[]
}

/** One app role's connection, and organizations A (its own) and B (another), with a row per table each. */
export interface Tenants {
  role: Role
  admin: Client
  client: Client
  fixtures: Record<string, Fixture>
  a: Organization
  b: Organization
}

const GRANTS: Grant[] = ['select', 'insert', 'update', 'delete']

export async function connectTenants(
  urls: ReturnType<typeof urlsFor>,
  role: Role,
  fixtures: Record<string, Fixture>,
): Promise<Tenants> {
  const admin = new Client({ connectionString: urls.admin })
  const client = new Client({ connectionString: role === 'opspilot_api' ? urls.api : urls.worker })
  await admin.connect()
  await client.connect()
  const a = await createOrganization(admin, fixtures)
  const b = await createOrganization(admin, fixtures)
  return { role, admin, client, fixtures, a, b }
}

export async function disconnect({ admin, client }: Tenants): Promise<void> {
  await client.end()
  await admin.end()
}

function fixtureFor({ fixtures }: Tenants, table: string): Fixture {
  const fixture = fixtures[table]
  if (!fixture) throw new Error(`No fixture for ${table}`)
  return fixture
}

/** The row this role inserts. With another one, a missing grant or a second policy could refuse it, not isolation. */
function appRow(
  { fixtures, role }: Tenants,
  table: string,
  organizationId: string,
  ids: Record<string, string>,
): Record<string, unknown> {
  const fixture = fixtures[table]!
  return fixture.appRow?.(organizationId, ids, role) ?? fixture.row(organizationId, ids)
}

function insert(table: string, row: Record<string, unknown>): Statement {
  const columns = Object.keys(row)
  return {
    text: `insert into ${escapeIdentifier(table)} (${columns.map((column) => escapeIdentifier(column)).join(', ')})
      values (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
    values: Object.values(row),
  }
}

// The unfiltered statements have no WHERE or RETURNING and set only constants. A statement that reads
// a column also gets the SELECT policy applied, which would hide an open UPDATE or DELETE policy.
function updateAll(table: string, changes: Record<string, unknown>): Statement {
  const assignments = Object.keys(changes).map((column, index) => `${escapeIdentifier(column)} = $${index + 1}`)
  return {
    text: `update ${escapeIdentifier(table)} set ${assignments.join(', ')}`,
    values: Object.values(changes),
  }
}

function update(table: string, id: string | undefined, changes: Record<string, unknown>): Statement {
  const { text, values } = updateAll(table, changes)
  return { text: `${text} where id = $${values.length + 1}`, values: [...values, id] }
}

function removeAll(table: string): Statement {
  return { text: `delete from ${escapeIdentifier(table)}`, values: [] }
}

function remove(table: string, id: string | undefined): Statement {
  return { text: `${removeAll(table).text} where id = $1`, values: [id] }
}

export async function createOrganization(admin: Client, fixtures: Record<string, Fixture>): Promise<Organization> {
  // Accounts belong to no organization, so they have no fixture. A membership needs one.
  const user = await admin.query<{ id: string }>(
    `insert into identity.users (email, name, password_hash) values ($1, 'Test', 'none') returning id`,
    [`${randomName()}@example.com`],
  )
  const organization: Organization = { id: randomUUID(), rows: { user: user.rows[0]!.id } }
  for (const [table, fixture] of Object.entries(fixtures)) {
    const { text, values } = insert(table, fixture.row(organization.id, organization.rows))
    const { rows } = await admin.query<{ id: string }>(`${text} returning id`, values)
    organization.rows[table] = rows[0]!.id
  }
  return organization
}

/** A new organization with a row in every table listed before this one. Some parents allow only one child row. */
function organizationWithout({ admin, fixtures }: Tenants, table: string): Promise<Organization> {
  const entries = Object.entries(fixtures)
  const position = entries.findIndex(([name]) => name === table)
  return createOrganization(admin, Object.fromEntries(entries.slice(0, position)))
}

/** Everything the organization has in every tenant table, read past row-level security. */
async function contentsOf({ admin, fixtures }: Tenants, organization: Organization) {
  const contents: Record<string, unknown[]> = {}
  for (const [table, fixture] of Object.entries(fixtures)) {
    const { rows } = await admin.query(
      `select * from ${escapeIdentifier(table)} where ${escapeIdentifier(fixture.tenantColumn)} = $1 order by id`,
      [organization.id],
    )
    contents[table] = rows
  }
  return contents
}

interface RunOptions {
  organization?: Organization | null
  keep?: boolean
}

/** Runs one statement in its own transaction, as organization A unless told otherwise. */
async function run(
  { client, a }: Tenants,
  { text, values }: Statement,
  { organization = a, keep = true }: RunOptions = {},
) {
  await client.query('begin')
  try {
    if (organization) await client.query(`select set_config('app.org_id', $1, true)`, [organization.id])
    const result = await client.query<Record<string, unknown>>(text, values)
    await client.query(keep ? 'commit' : 'rollback')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

/** The number of rows a write changed, or the error code that refused it. */
async function attempt(tenants: Tenants, statement: Statement, options?: RunOptions): Promise<number | string> {
  try {
    return (await run(tenants, statement, options)).rowCount ?? 0
  } catch (error) {
    if (error instanceof DatabaseError && error.code) return error.code
    throw error
  }
}

function canSelect(tenants: Tenants, table: string): boolean {
  return fixtureFor(tenants, table).grants[tenants.role].includes('select')
}

export async function seesOnlyOwnRows(tenants: Tenants, table: string): Promise<void> {
  const { a } = tenants
  const tenantColumn = escapeIdentifier(fixtureFor(tenants, table).tenantColumn)
  const text = `select id, ${tenantColumn} as organization from ${escapeIdentifier(table)}`
  const statement = { text, values: [] }
  if (!canSelect(tenants, table)) {
    expect(await attempt(tenants, statement)).toBe('42501')
    return
  }
  const { rows } = await run(tenants, statement)
  expect(rows).toEqual([{ id: a.rows[table], organization: a.id }])
}

export async function seesNothingWithoutOrganization(tenants: Tenants, table: string): Promise<void> {
  const statement = { text: `select count(*)::int as count from ${escapeIdentifier(table)}`, values: [] }
  if (!canSelect(tenants, table)) {
    expect(await attempt(tenants, statement)).toBe('42501')
    return
  }
  const { rows } = await run(tenants, statement, { organization: null })
  expect(rows).toEqual([{ count: 0 }])
}

export async function cannotUpdateAnother(tenants: Tenants, table: string): Promise<void> {
  const before = await contentsOf(tenants, tenants.b)
  const statement = update(table, tenants.b.rows[table], fixtureFor(tenants, table).change())
  expect([0, '42501']).toContain(await attempt(tenants, statement))
  expect(await contentsOf(tenants, tenants.b)).toEqual(before)
}

export async function cannotDeleteAnother(tenants: Tenants, table: string): Promise<void> {
  const before = await contentsOf(tenants, tenants.b)
  expect([0, '42501']).toContain(await attempt(tenants, remove(table, tenants.b.rows[table])))
  expect(await contentsOf(tenants, tenants.b)).toEqual(before)
}

export async function cannotInsertForAnother(tenants: Tenants, table: string): Promise<void> {
  const { b } = tenants
  const before = await contentsOf(tenants, b)
  expect(await attempt(tenants, insert(table, appRow(tenants, table, b.id, b.rows)))).toBe('42501')
  expect(await contentsOf(tenants, b)).toEqual(before)
}

/** A has one row in each table, so an unfiltered write that stays inside A changes exactly one. */
async function reachesOnlyOwnRow(tenants: Tenants, table: string, write: Write, statement: Statement): Promise<void> {
  const granted = fixtureFor(tenants, table).grants[tenants.role].includes(write)
  // Rolled back. No other connection can see an uncommitted change, so the row count is the evidence.
  expect(await attempt(tenants, statement, { keep: false })).toBe(granted ? 1 : '42501')
}

export async function unfilteredUpdateStaysInside(tenants: Tenants, table: string): Promise<void> {
  const changes = fixtureFor(tenants, table).bulkChange()
  await reachesOnlyOwnRow(tenants, table, 'update', updateAll(table, changes))
}

export async function unfilteredDeleteStaysInside(tenants: Tenants, table: string): Promise<void> {
  await reachesOnlyOwnRow(tenants, table, 'delete', removeAll(table))
}

// Without these, a refused write above could come from a broken test rather than from isolation.
export async function hasListedGrants(tenants: Tenants, table: string): Promise<void> {
  const { rows } = await tenants.admin.query<Record<Grant, boolean>>(
    `select has_any_column_privilege($1, $2::regclass, 'select') as "select",
       has_any_column_privilege($1, $2::regclass, 'insert') as "insert",
       has_any_column_privilege($1, $2::regclass, 'update') as "update",
       has_table_privilege($1, $2::regclass, 'delete') as "delete"`,
    [tenants.role, table],
  )
  expect(GRANTS.filter((grant) => rows[0]![grant])).toEqual(fixtureFor(tenants, table).grants[tenants.role])
}

export async function hasListedColumns(tenants: Tenants, table: string): Promise<void> {
  const { rows } = await tenants.admin.query<{ name: string; canRead: boolean; canInsert: boolean; canUpdate: boolean }>(
    `select attname as name, has_column_privilege($1, attrelid, attnum, 'select') as "canRead",
       has_column_privilege($1, attrelid, attnum, 'insert') as "canInsert",
       has_column_privilege($1, attrelid, attnum, 'update') as "canUpdate"
     from pg_attribute where attrelid = $2::regclass and attnum > 0 and not attisdropped`,
    [tenants.role, table],
  )
  const namesOf = (columns: typeof rows) => columns.map(({ name }) => name).sort()
  const { insertable, updatable, hidden } = fixtureFor(tenants, table)
  const allowed = insertable[tenants.role]
  expect(namesOf(rows.filter(({ canInsert }) => canInsert))).toEqual(allowed === 'all' ? namesOf(rows) : [...allowed].sort())
  expect(namesOf(rows.filter(({ canUpdate }) => canUpdate))).toEqual([...updatable[tenants.role]].sort())
  // Without `select`, every column is hidden, and the list of grants says so.
  const unreadable = canSelect(tenants, table) ? rows.filter(({ canRead }) => !canRead) : []
  expect(namesOf(unreadable)).toEqual([...(hidden?.[tenants.role] ?? [])].sort())
}

export async function canWriteOwnRow(tenants: Tenants, table: string, write: Write): Promise<void> {
  const fixture = fixtureFor(tenants, table)
  const organization = write === 'insert' ? await organizationWithout(tenants, table) : tenants.a
  const statements: Record<Write, () => Statement> = {
    insert: () => insert(table, appRow(tenants, table, organization.id, organization.rows)),
    update: () => update(table, organization.rows[table], fixture.change()),
    delete: () => remove(table, organization.rows[table]),
  }
  // Rolled back, so the other checks keep seeing one row per table.
  expect(await attempt(tenants, statements[write](), { organization, keep: false })).toBe(1)
}

export async function cannotAttach(tenants: Tenants, table: string, parent: string): Promise<void> {
  const { a, b, role } = tenants
  const fixture = fixtureFor(tenants, table)
  const before = await contentsOf(tenants, b)
  const row = appRow(tenants, table, a.id, { ...a.rows, [parent]: b.rows[parent]! })
  // The foreign key refuses it, or the missing grant does where the role cannot insert at all.
  const refusal = fixture.grants[role].includes('insert') ? '23503' : '42501'
  expect(await attempt(tenants, insert(table, row))).toBe(refusal)
  expect(await contentsOf(tenants, b)).toEqual(before)
}

export async function cannotMove(tenants: Tenants, table: string): Promise<void> {
  const move = updateAll(table, { [fixtureFor(tenants, table).tenantColumn]: tenants.b.id })
  expect(await attempt(tenants, move, { keep: false })).toBe('42501')
}
