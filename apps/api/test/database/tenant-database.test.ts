import { randomUUID } from 'node:crypto'
import { type Transaction, sql } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { Database } from '../../src/database/schema.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { randomName } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

const admin = new Client({ connectionString: testUrls.admin })
// One connection, so every call reuses it.
const pool = new Pool({ connectionString: testUrls.api, max: 1 })
const tenants = new TenantDatabase(pool)
let orgA: string
let orgB: string

async function createOrganization(serviceName: string): Promise<string> {
  const { rows } = await admin.query<{ id: string }>('insert into organizations (name) values ($1) returning id', [
    randomName(),
  ])
  const { id } = rows[0]!
  await admin.query('insert into services (organization_id, name) values ($1, $2)', [id, serviceName])
  return id
}

async function serviceNames(trx: Transaction<Database>): Promise<string[]> {
  const rows = await trx.selectFrom('services').select('name').orderBy('name').execute()
  return rows.map((row) => row.name)
}

async function insertService(trx: Transaction<Database>, organizationId: string, name: string) {
  await trx.insertInto('services').values({ organization_id: organizationId, name }).execute()
}

async function backendId(trx: Transaction<Database>): Promise<number> {
  const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
  return rows[0]!.pid
}

beforeAll(async () => {
  await admin.connect()
  orgA = await createOrganization('a-service')
  orgB = await createOrganization('b-service')
})

afterAll(async () => {
  await pool.end()
  await admin.query('delete from services where organization_id = any($1)', [[orgA, orgB]])
  await admin.query('delete from organizations where id = any($1)', [[orgA, orgB]])
  await admin.end()
})

test('returns only the given organization', async () => {
  expect(await tenants.run(orgA, serviceNames)).toEqual(['a-service'])
  expect(await tenants.run(orgB, serviceNames)).toEqual(['b-service'])
})

test('leaves nothing behind on the connection', async () => {
  await tenants.run(orgA, serviceNames)
  expect((await pool.query('select * from services')).rows).toEqual([])
})

test('rolls back and leaves nothing behind after an error', async () => {
  await expect(
    tenants.run(orgA, async (trx) => {
      await insertService(trx, orgA, 'half-done')
      throw new Error('stop')
    }),
  ).rejects.toThrow('stop')
  expect((await pool.query('select * from services')).rows).toEqual([])
  expect(await tenants.run(orgA, serviceNames)).toEqual(['a-service'])
})

test('keeps simultaneous organizations apart', async () => {
  const sharedPool = new Pool({ connectionString: testUrls.api, max: 5 })
  try {
    const shared = new TenantDatabase(sharedPool)
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => shared.run(i % 2 ? orgA : orgB, serviceNames)),
    )
    results.forEach((names, i) => expect(names).toEqual([i % 2 ? 'a-service' : 'b-service']))
  } finally {
    await sharedPool.end()
  }
})

test('does not reuse a connection whose rollback timed out', async () => {
  const impatientPool = new Pool({ connectionString: testUrls.api, max: 1, query_timeout: 500 })
  try {
    const impatient = new TenantDatabase(impatientPool)
    let backendA: number | undefined
    await expect(
      impatient.run(orgA, async (trx) => {
        backendA = await backendId(trx)
        await insertService(trx, orgA, 'timed-out')
        // Outlasts both this query's timeout and the rollback's.
        await sql`select pg_sleep(2)`.execute(trx)
      }),
    ).rejects.toThrow('Query read timeout')

    // Wait for the server to finish the sleep. A reused connection would now take B's queries, and B's
    // commit would commit A's row along with them.
    await expect
      .poll(
        async () =>
          (await admin.query("select 1 from pg_stat_activity where pid = $1 and state = 'active'", [backendA])).rowCount,
        { timeout: 5000 },
      )
      .toBe(0)
    const [backendB, namesB] = await impatient.run(orgB, async (trx) => [await backendId(trx), await serviceNames(trx)])

    const { rows } = await admin.query('select name from services where organization_id = $1', [orgA])
    expect(rows).toEqual([{ name: 'a-service' }])
    expect(namesB).toEqual(['b-service'])
    expect(backendB).not.toBe(backendA)
  } finally {
    await impatientPool.end()
  }
})

test('accepts a UUID of any version', async () => {
  expect(await tenants.run(randomUUID(), serviceNames)).toEqual([])
})

test.each(['', ' ', 'not-a-uuid', undefined, `${randomUUID()} `, `x${randomUUID()}`])(
  'refuses organization ID %j',
  async (id) => {
    const work = vi.fn()
    // The whole message, so that it cannot include the value.
    await expect(tenants.run(id as string, work)).rejects.toThrow(/^A valid organization ID is required$/)
    expect(work).not.toHaveBeenCalled()
  },
)
