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

// Kysely skips the rollback for errors that say a transaction has already ended, without checking
// which transaction they came from.
async function expectRolledBack(sharedPool: Pool, rejection: Promise<unknown>, thrown: () => unknown) {
  const error = await rejection.then(
    () => expect.unreachable('run should have rejected'),
    (reason: unknown) => reason,
  )
  expect(error).toBe(thrown())
  expect.soft((await sharedPool.query('select * from services')).rows).toEqual([])
  await new TenantDatabase(sharedPool).run(orgA, serviceNames)
  const { rows } = await admin.query('select name from services where organization_id = $1', [orgB])
  expect(rows).toEqual([{ name: 'b-service' }])
}

test('rolls back when a nested run fails to commit', async () => {
  // The nested run needs a second connection.
  const nestingPool = new Pool({ connectionString: testUrls.api, max: 2 })
  try {
    const nesting = new TenantDatabase(nestingPool)
    let thrown: unknown
    const rejection = nesting.run(orgB, async (trx) => {
      await insertService(trx, orgB, 'from-nested')
      try {
        // Swallowing a failed query leaves the inner transaction aborted, so its commit fails.
        await nesting.run(orgA, async (inner) => {
          await sql`select 1 / 0`.execute(inner).catch(() => {})
        })
      } catch (error) {
        thrown = error
        throw error
      }
    })
    await expectRolledBack(nestingPool, rejection, () => thrown)
    expect(thrown).toBeInstanceOf(Error)
  } finally {
    await nestingPool.end()
  }
})

test('rolls back when work uses a transaction kept from an earlier run', async () => {
  let kept!: Transaction<Database>
  await tenants.run(orgA, (trx) => {
    kept = trx
    return Promise.resolve()
  })
  let thrown: unknown
  const rejection = tenants.run(orgB, async (trx) => {
    await insertService(trx, orgB, 'from-leaked')
    try {
      await serviceNames(kept)
    } catch (error) {
      thrown = error
      throw error
    }
  })
  await expectRolledBack(pool, rejection, () => thrown)
  expect(thrown).toBeInstanceOf(Error)
})

test('passes on a thrown value that is not an Error', async () => {
  const thrown: unknown = { reason: 'stop' }
  const work = async (trx: Transaction<Database>) => {
    await serviceNames(trx)
    throw thrown
  }
  await expect(tenants.run(orgA, work)).rejects.toBe(thrown)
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
