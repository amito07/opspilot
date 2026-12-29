import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import type { Insertable, Selectable } from 'kysely'
import { afterAll, beforeAll, describe, expect, expectTypeOf, test } from 'vitest'
import { createKey, parseKey } from '../../src/credentials/credential-key.js'
import type { IntegrationCredentialsTable } from '../../src/database/schema.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { describeFailure, main } from '../../src/operator/main.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { randomName } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

const admin = new Client({ connectionString: testUrls.admin })
const api = new Client({ connectionString: testUrls.api })
const worker = new Client({ connectionString: testUrls.worker })
const pool = new Pool({ connectionString: testUrls.migrator })
const tenants = new TenantDatabase(pool)

beforeAll(async () => {
  await Promise.all([admin.connect(), api.connect(), worker.connect()])
})

afterAll(async () => {
  await Promise.all([admin.end(), api.end(), worker.end(), pool.end()])
})

/** A credential for a new organization, and what the lookup should say about it. */
async function newCredential(options: { expiresAt?: Date } = {}) {
  const organizationId = await createOrganization(tenants, randomName())
  const key = await createCredential(tenants, {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['logs', 'metrics'],
    ...options,
  })
  return { organizationId, key, ...parseKey(key)! }
}

async function find(keyId: string, secretHash: Buffer) {
  const { rows } = await api.query<Record<string, unknown>>('select * from app.find_credential($1, $2)', [
    keyId,
    secretHash,
  ])
  return rows
}

async function rowsOf(table: 'services' | 'service_environments' | 'integration_credentials', organizationId: string) {
  const { rows } = await admin.query<Record<string, unknown>>(`select * from ${table} where organization_id = $1`, [
    organizationId,
  ])
  return rows
}

test('creates an organization, service, environment and credential', async () => {
  const { organizationId, keyId, secretHash } = await newCredential()
  const [service] = await rowsOf('services', organizationId)
  const [environment] = await rowsOf('service_environments', organizationId)

  expect(service).toMatchObject({ name: 'payment-service' })
  expect(environment).toMatchObject({ name: 'production', service_id: service!.id })
  expect(await find(keyId, secretHash)).toEqual([
    {
      organization_id: organizationId,
      service_id: service!.id,
      environment_id: environment!.id,
      capabilities: ['logs', 'metrics'],
    },
  ])
})

test('reuses a service and environment that already exist', async () => {
  const { organizationId } = await newCredential()
  await createCredential(tenants, {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['deployments'],
  })
  expect(await rowsOf('services', organizationId)).toHaveLength(1)
  expect(await rowsOf('service_environments', organizationId)).toHaveLength(1)
  expect(await rowsOf('integration_credentials', organizationId)).toHaveLength(2)
})

test('stores only the hash', async () => {
  const { organizationId, key, secretHash } = await newCredential()
  const { rows } = await admin.query<{ row: string }>(
    'select c::text as row from integration_credentials c where organization_id = $1',
    [organizationId],
  )
  const secret = key.slice(-43)
  expect(rows[0]!.row).toContain(secretHash.toString('hex'))
  expect(rows[0]!.row).not.toContain(secret)
  expect(rows[0]!.row).not.toContain(Buffer.from(secret, 'base64url').toString('hex'))
})

test('finds nothing for a wrong secret, an expired or a revoked credential', async () => {
  const live = await newCredential({ expiresAt: new Date(Date.now() + 60_000) })
  const expired = await newCredential({ expiresAt: new Date(Date.now() - 60_000) })
  const revoked = await newCredential()
  await admin.query('update integration_credentials set revoked_at = now() where key_id = $1', [revoked.keyId])

  expect(await find(live.keyId, live.secretHash)).toHaveLength(1)
  expect(await find(live.keyId, createKey().secretHash)).toEqual([])
  expect(await find(expired.keyId, expired.secretHash)).toEqual([])
  expect(await find(revoked.keyId, revoked.secretHash)).toEqual([])
})

test('the dates of a credential are optional to write and never undefined to read', () => {
  type Dates = 'expires_at' | 'revoked_at'
  expectTypeOf<Pick<Selectable<IntegrationCredentialsTable>, Dates>>().toEqualTypeOf<Record<Dates, Date | null>>()
  expectTypeOf<Pick<Insertable<IntegrationCredentialsTable>, Dates>>().toEqualTypeOf<
    Partial<Record<Dates, Date | null>>
  >()
})

test('neither app role can read the credentials table', async () => {
  for (const client of [api, worker]) {
    await expect(client.query('select * from integration_credentials')).rejects.toMatchObject({ code: '42501' })
  }
})

test('the worker cannot call the lookup', async () => {
  const { keyId, secretHash } = createKey()
  await expect(worker.query('select * from app.find_credential($1, $2)', [keyId, secretHash])).rejects.toMatchObject({
    code: '42501',
  })
})

test('refuses an organization that does not exist', async () => {
  const organizationId = randomUUID()
  await expect(
    createCredential(tenants, {
      organizationId,
      service: 'payment-service',
      environment: 'production',
      capabilities: ['logs'],
    }),
  ).rejects.toThrow('No organization has that ID')
  expect(await rowsOf('services', organizationId)).toEqual([])
})

describe('the operator command', () => {
  const env = { MIGRATOR_DATABASE_URL: testUrls.migrator }
  const credential = (changes: Record<string, string> = {}) => [
    'create-credential',
    ...Object.entries({
      organization: randomUUID(),
      service: 'payment-service',
      environment: 'production',
      capabilities: 'logs',
      ...changes,
    }).flatMap(([name, value]) => [`--${name}`, value]),
  ]

  test('returns only the new ID, then only the new key', async () => {
    const organizationId = await main(['create-organization', '--name', 'Acme'], env)
    const key = await main(
      credential({ organization: organizationId, capabilities: 'logs,metrics', 'expires-in-days': '90' }),
      env,
    )

    const { keyId, secretHash } = parseKey(key)!
    expect(await find(keyId, secretHash)).toMatchObject([
      { organization_id: organizationId, capabilities: ['logs', 'metrics'] },
    ])
    const [row] = await rowsOf('integration_credentials', organizationId)
    const days = ((row!.expires_at as Date).getTime() - (row!.created_at as Date).getTime()) / 86_400_000
    expect(days).toBeCloseTo(90, 2)
  })

  test.each([
    ['no command', [], 'Unknown command'],
    ['an unknown command', ['delete-everything'], 'Unknown command'],
    ['a missing name', ['create-organization'], '--name is required'],
    ['a missing service', ['create-credential', '--organization', randomUUID()], '--service is required'],
    ['an unknown option', ['create-organization', '--nmae', 'Acme'], "Unknown option '--nmae'"],
    ['a stray argument', ['create-organization', '--name', 'Acme', 'Ltd'], 'Unexpected argument'],
    ['a service name with capitals', credential({ service: 'Payments' }), '--service must be'],
    ['a service name that is too long', credential({ service: 'a'.repeat(64) }), '--service must be'],
    ['an environment name with a space', credential({ environment: 'my prod' }), '--environment must be'],
    ['a bad capability', credential({ capabilities: 'logs,traces' }), '--capabilities must be'],
    ['a bad organization ID', credential({ organization: 'acme' }), 'A valid organization ID is required'],
    ['zero days', credential({ 'expires-in-days': '0' }), '--expires-in-days must be'],
    ['part of a day', credential({ 'expires-in-days': '1.5' }), '--expires-in-days must be'],
    ['days that are not a number', credential({ 'expires-in-days': 'soon' }), '--expires-in-days must be'],
  ])('refuses %s', async (_name, args, message) => {
    await expect(main(args, env)).rejects.toThrow(message)
  })

  test('does not repeat a bad name back', async () => {
    await expect(main(credential({ service: 'Planted' }), env)).rejects.not.toThrow('Planted')
  })

  test('shows the message of a failure, or its code when there is none', () => {
    // What Node reports when every address of a host refuses the connection.
    const unreachable = Object.assign(new AggregateError([new Error('planted')]), { code: 'ECONNREFUSED' })
    expect(describeFailure(unreachable)).toBe('The command failed (ECONNREFUSED)')
    expect(describeFailure(new Error('No organization has that ID'))).toBe('No organization has that ID')
    expect(describeFailure('planted')).toBe('The command failed')
  })

  test('needs MIGRATOR_DATABASE_URL', async () => {
    await expect(main(['create-organization', '--name', 'Acme'], {})).rejects.toThrow(
      'MIGRATOR_DATABASE_URL is required',
    )
  })
})
