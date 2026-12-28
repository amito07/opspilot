import { randomUUID } from 'node:crypto'
import { Client, DatabaseError, escapeIdentifier } from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { testUrls } from '../test-database.js'
import { type Fixture, fixtures, type Write } from './fixtures.js'

interface Organization {
  id: string
  /** The id of its row in each tenant table. */
  rows: Record<string, string>
}

interface Statement {
  text: string
  values: unknown[]
}

const ROLES = [
  ['opspilot_api', testUrls.api],
  ['opspilot_worker', testUrls.worker],
] as const
const WRITES: Write[] = ['insert', 'update', 'delete']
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

function fixtureFor(table: string): Fixture {
  const fixture = fixtures[table]
  if (!fixture) throw new Error(`No fixture for ${table}`)
  return fixture
}

function insert(table: string, row: Record<string, unknown>): Statement {
  const columns = Object.keys(row)
  return {
    text: `insert into ${escapeIdentifier(table)} (${columns.map((column) => escapeIdentifier(column)).join(', ')})
      values (${columns.map((_, index) => `$${index + 1}`).join(', ')}) returning id`,
    values: Object.values(row),
  }
}

function update(table: string, id: string | undefined, changes: Record<string, unknown>): Statement {
  const assignments = Object.keys(changes).map((column, index) => `${escapeIdentifier(column)} = $${index + 2}`)
  return {
    text: `update ${escapeIdentifier(table)} set ${assignments.join(', ')} where id = $1`,
    values: [id, ...Object.values(changes)],
  }
}

function remove(table: string, id: string | undefined): Statement {
  return { text: `delete from ${escapeIdentifier(table)} where id = $1`, values: [id] }
}

async function createOrganization(): Promise<Organization> {
  const organization: Organization = { id: randomUUID(), rows: {} }
  for (const [table, fixture] of tables) {
    const { text, values } = insert(table, fixture.row(organization.id, organization.rows))
    const { rows } = await admin.query<{ id: string }>(text, values)
    organization.rows[table] = rows[0]!.id
  }
  return organization
}

/** Everything the organization has in every tenant table, read past row-level security. */
async function contentsOf(organization: Organization) {
  const contents: Record<string, unknown[]> = {}
  for (const [table, fixture] of tables) {
    const { rows } = await admin.query(
      `select * from ${escapeIdentifier(table)} where ${escapeIdentifier(fixture.tenantColumn)} = $1 order by id`,
      [organization.id],
    )
    contents[table] = rows
  }
  return contents
}

test('every tenant table has a fixture', async () => {
  expect(Object.keys(fixtures).sort()).toEqual(await tenantTableNames())
})

test.each(tables)('the %s fixture names the tables its rows point to', async (table, fixture) => {
  const { rows } = await admin.query<{ name: string }>(
    `select distinct target.relname as name from pg_constraint k join pg_class target on target.oid = k.confrelid
     where k.contype = 'f' and k.conrelid = $1::regclass and target.relname <> 'organizations'`,
    [table],
  )
  expect([...fixture.parents].sort()).toEqual(rows.map((row) => row.name).sort())
})

describe.each(ROLES)('as %s', (role, url) => {
  const client = new Client({ connectionString: url })
  let a: Organization
  let b: Organization

  beforeAll(async () => {
    await client.connect()
    a = await createOrganization()
    b = await createOrganization()
  })

  afterAll(async () => {
    await client.end()
  })

  /** Runs one statement in its own transaction, as organization A unless told otherwise. */
  async function run(
    { text, values }: Statement,
    { organization = a, keep = true }: { organization?: Organization | null; keep?: boolean } = {},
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
  async function attempt(statement: Statement, options?: { keep: boolean }): Promise<number | string> {
    try {
      return (await run(statement, options)).rowCount ?? 0
    } catch (error) {
      if (error instanceof DatabaseError && error.code) return error.code
      throw error
    }
  }

  describe.each(tables)('%s', (table, fixture) => {
    const name = escapeIdentifier(table)
    const tenantColumn = escapeIdentifier(fixture.tenantColumn)

    test('sees only its own rows', async () => {
      const { rows } = await run({ text: `select id, ${tenantColumn} as organization from ${name}`, values: [] })
      expect(rows).toEqual([{ id: a.rows[table], organization: a.id }])
    })

    test('sees nothing without an organization', async () => {
      const statement = { text: `select count(*)::int as count from ${name}`, values: [] }
      const { rows } = await run(statement, { organization: null })
      expect(rows).toEqual([{ count: 0 }])
    })

    test('cannot update another organization', async () => {
      const before = await contentsOf(b)
      expect([0, '42501']).toContain(await attempt(update(table, b.rows[table], fixture.change())))
      expect(await contentsOf(b)).toEqual(before)
    })

    test('cannot delete another organization', async () => {
      const before = await contentsOf(b)
      expect([0, '42501']).toContain(await attempt(remove(table, b.rows[table])))
      expect(await contentsOf(b)).toEqual(before)
    })

    test('cannot insert for another organization', async () => {
      const before = await contentsOf(b)
      expect(await attempt(insert(table, fixture.row(b.id, b.rows)))).toBe('42501')
      expect(await contentsOf(b)).toEqual(before)
    })

    // Without these, a refused write above could come from a broken test rather than from isolation.
    test('has exactly the write grants its fixture lists', async () => {
      const { rows } = await admin.query<Record<Write, boolean>>(
        `select has_any_column_privilege($1, $2::regclass, 'insert') as insert,
           has_any_column_privilege($1, $2::regclass, 'update') as update,
           has_table_privilege($1, $2::regclass, 'delete') as delete`,
        [role, table],
      )
      expect(WRITES.filter((write) => rows[0]![write])).toEqual(fixture.writes[role])
    })

    test.each(fixture.writes[role])('can %s its own row', async (write) => {
      const statements: Record<Write, () => Statement> = {
        insert: () => insert(table, fixture.row(a.id, a.rows)),
        update: () => update(table, a.rows[table], fixture.change()),
        delete: () => remove(table, a.rows[table]),
      }
      // Rolled back, so the other tests keep seeing one row per table.
      expect(await attempt(statements[write](), { keep: false })).toBe(1)
    })
  })

  if (role === 'opspilot_api') {
    describe('across organizations', () => {
      test.each(childLinks)('cannot attach a %s row to another organization’s %s', async (table, parent) => {
        const fixture = fixtureFor(table)
        const before = await contentsOf(b)
        const row = fixture.row(a.id, { ...a.rows, [parent]: b.rows[parent]! })
        // The foreign key refuses it, or the missing grant does where the role cannot insert at all.
        const refusal = fixture.writes[role].includes('insert') ? '23503' : '42501'
        expect(await attempt(insert(table, row))).toBe(refusal)
        expect(await contentsOf(b)).toEqual(before)
      })

      test.each(tables)('cannot move its own %s row to another organization', async (table, fixture) => {
        const before = { a: await contentsOf(a), b: await contentsOf(b) }
        const move = update(table, a.rows[table], { [fixture.tenantColumn]: b.id })
        expect(await attempt(move)).toBe('42501')
        expect({ a: await contentsOf(a), b: await contentsOf(b) }).toEqual(before)
      })
    })
  }
})
