import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import type { Insertable, Selectable } from 'kysely'
import { afterAll, beforeAll, describe, expect, expectTypeOf, test, vi } from 'vitest'
import { hashToken } from '../../src/auth/token.js'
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
  const [credential] = await rowsOf('integration_credentials', organizationId)
  expect(await find(keyId, secretHash)).toEqual([
    {
      credential_id: credential!.id,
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

test('neither app role can read every column of the credentials table', async () => {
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

describe('a dependency between services', () => {
  const env = { MIGRATOR_DATABASE_URL: testUrls.migrator }
  const add = (organizationId: string, service: string, dependsOn: string) =>
    main(['add-dependency', '--organization', organizationId, '--service', service, '--depends-on', dependsOn], env)
  const addServices = async (...names: string[]) => {
    const organizationId = await createOrganization(tenants, randomName())
    await admin.query('insert into services (organization_id, name) select $1, unnest($2::text[])', [organizationId, names])
    return organizationId
  }

  test('is added to the others, once', async () => {
    const organizationId = await addServices('shop', 'stock', 'fraud')
    await expect(add(organizationId, 'shop', 'stock')).resolves.toBe('shop depends on stock')
    await add(organizationId, 'shop', 'fraud')
    await add(organizationId, 'shop', 'stock')
    const { rows } = await admin.query(
      `select actor_type, details from audit_events
       where organization_id = $1 and action = 'service.dependencies_changed' order by id`,
      [organizationId],
    )
    expect(rows).toEqual([
      { actor_type: 'operator', details: { added: ['stock'], removed: [] } },
      { actor_type: 'operator', details: { added: ['fraud'], removed: [] } },
    ])
  })

  test('needs two services of the organization', async () => {
    const organizationId = await addServices('shop', 'stock')
    await addServices('fraud')
    await expect(add(organizationId, 'shop', 'shop')).rejects.toThrow('A service cannot depend on itself')
    await expect(add(organizationId, 'shop', 'fraud')).rejects.toThrow('The organization does not have both services')
    await expect(add(organizationId, 'Shop', 'stock')).rejects.toThrow('--service must be')
  })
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
    [
      'an unknown option',
      ['create-organization', '--nmae', 'Acme'],
      'Unknown option. create-organization accepts --name',
    ],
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

  const incident = (changes: Record<string, string> = {}) => [
    'create-incident',
    ...Object.entries({
      organization: randomUUID(),
      service: 'payment-service',
      environment: 'production',
      title: 'Payment API latency',
      severity: 'sev2',
      from: '2026-12-29T10:00:00Z',
      to: '2026-12-29T10:30:00Z',
      ...changes,
    }).flatMap(([name, value]) => [`--${name}`, value]),
  ]

  // Nothing listens there, so a command that tried to connect would report that instead.
  const unreachable = { MIGRATOR_DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' }

  test.each([
    ['a service name with capitals', incident({ service: 'Planted' }), '--service must be'],
    ['an unknown severity', incident({ severity: 'planted' }), '--severity must be one of sev1, sev2, sev3, sev4'],
    ['a time without a zone', incident({ from: '2026-12-29T10:00:00' }), '--from must be a time with a zone'],
    ['a day that does not exist', incident({ to: '2026-02-30T10:00:00Z' }), '--to must be a time'],
    ['a time in words', incident({ to: 'planted' }), '--to must be a time'],
    ['a window over 6 hours', incident({ to: '2026-12-29T16:00:01Z' }), 'at most 6 hours'],
    ['a blank title', incident({ title: ' ' }), 'The title must be 1 to 200 characters'],
    ['a long title', incident({ title: 'planted'.repeat(30) }), 'The title must be 1 to 200 characters'],
    ['a bad organization ID', incident({ organization: 'planted' }), 'A valid organization ID is required'],
    [
      'a bad incident ID',
      ['start-investigation', '--organization', randomUUID(), '--incident', 'planted'],
      '--incident must be a valid ID',
    ],
    [
      'a bad investigation ID',
      ['show-report', '--organization', randomUUID(), '--investigation', 'planted'],
      '--investigation must be a valid ID',
    ],
    [
      'an unknown option',
      ['show-report', '--planted'],
      'Unknown option. show-report accepts --organization, --investigation, --wait',
    ],
    ['an unknown option with a value', ['create-organization', '--planted=planted'], 'Unknown option'],
    ['an unknown short option', ['create-organization', '-planted'], 'Unknown option'],
  ])('refuses %s before it connects, without repeating it', async (_name, args, message) => {
    const error: unknown = await main(args, unreachable).catch((reason: unknown) => reason)
    expect(describeFailure(error)).toContain(message)
    expect(describeFailure(error)).not.toMatch(/planted/i)
  })

  /** An incident and its investigation, made with the commands themselves. */
  async function newInvestigation() {
    const { organizationId } = await newCredential()
    // Any age is allowed, and an offset counts.
    const incidentId = await main(
      incident({ organization: organizationId, from: '2020-01-01T12:00:00+02:00', to: '2020-01-01T10:30:00Z' }),
      env,
    )
    const id = await main(['start-investigation', '--organization', organizationId, '--incident', incidentId], env)
    return { id, show: ['show-report', '--organization', organizationId, '--investigation', id] }
  }

  async function setStatus(id: string, status: string, errorCode: string | null = null) {
    await admin.query('update investigations set status = $1, error_code = $2 where id = $3', [status, errorCode, id])
  }

  test('creates an incident, starts its investigation and shows it', async () => {
    const { show } = await newInvestigation()
    const text = await main(show, env)
    expect(text).toContain('Window 2020-01-01 10:00-10:30 UTC   payment-service / production')
    expect(text).toContain('The investigation is waiting to start.')
  })

  test('--wait returns once the investigation has finished', async () => {
    const { id, show } = await newInvestigation()
    const read = vi.spyOn(TenantDatabase.prototype, 'run')
    try {
      const shown = main([...show, '--wait'], env, { intervalMs: 5, limitMs: 4000 })
      // Changed only after the first read, which therefore saw a queued investigation.
      await vi.waitFor(() => expect(read).toHaveResolved(), { interval: 5, timeout: 4000 })
      await setStatus(id, 'cancelled')
      expect(await shown).toContain('The investigation was cancelled.')
    } finally {
      read.mockRestore()
    }
  })

  test.each(['queued', 'running'])('--wait gives up on an investigation that stays %s', async (status) => {
    const { id, show } = await newInvestigation()
    await setStatus(id, status)
    const shown = main([...show, '--wait'], env, { intervalMs: 5, limitMs: 20 })
    await expect(shown).rejects.toThrow(`The investigation is still ${status}`)
  })

  test('a failed investigation is a failure of the command', async () => {
    const { id, show } = await newInvestigation()
    await setStatus(id, 'failed', 'timeout')
    for (const args of [show, [...show, '--wait']]) {
      await expect(main(args, env)).rejects.toThrow('The investigation failed because it took too long.')
    }
  })

  test('invite-admin gives a token that makes the first admin', async () => {
    const organizationId = await main(['create-organization', '--name', 'Acme'], env)
    // Another organization's open invite for the same email must stay as it is.
    const otherId = await main(['create-organization', '--name', 'Other'], env)
    const email = `${randomName()}@example.com`
    const invite = (organization: string) => main(['invite-admin', '--organization', organization, '--email', email], env)
    const other = await invite(otherId)
    const replaced = await invite(organizationId)
    const token = await invite(organizationId)
    expect(token).toMatch(/^[\w-]{43}$/)

    const accept = async (link: string) => {
      const { rows } = await api.query<{ result: string }>(
        `select app.accept_invite_as_new_user($1, 'Ada', 'hash', sha256(uuidv7()::text::bytea)) as result`,
        [hashToken(link)],
      )
      return rows[0]!.result
    }
    expect(await accept(replaced)).toBe('invalid_link')
    expect(await accept(token)).toBe('ok')
    const { rows } = await admin.query(
      `select u.email, m.role from organization_members m join identity.users u on u.id = m.user_id
       where m.organization_id = $1`,
      [organizationId],
    )
    expect(rows).toEqual([{ email, role: 'admin' }])
    expect(await accept(other)).toBe('sign_in_required')

    const error: unknown = await invite(organizationId).catch((reason: unknown) => reason)
    expect(describeFailure(error)).toBe('That email already belongs to a member')
  })

  test('invite-admin refuses an unknown organization, and never repeats a wrong argument', async () => {
    const invite = (organization: string, email: string, ...rest: string[]) =>
      ['invite-admin', '--organization', organization, '--email', email, ...rest]
    await expect(main(invite(randomUUID(), 'ada@example.com'), env)).rejects.toThrow('No organization has that ID')

    const wrong: [string[], string][] = [
      [invite('planted', 'ada@example.com'), 'A valid organization ID is required'],
      [invite(randomUUID(), 'planted'), 'email must be an email address'],
      [invite(randomUUID(), 'ada@example.com', 'planted'), 'Unexpected argument'],
      [invite(randomUUID(), 'ada@example.com', '--planted'), 'invite-admin accepts --organization, --email'],
    ]
    for (const [args, message] of wrong) {
      const error: unknown = await main(args, unreachable).catch((reason: unknown) => reason)
      expect(describeFailure(error)).toContain(message)
      expect(describeFailure(error)).not.toContain('planted')
    }
  })

  test('reset-password gives a token that works for an account in any organization', async () => {
    const email = `${randomName()}@example.com`
    await admin.query(`insert into identity.users (email, name, password_hash) values ($1, 'Ada', 'old')`, [email])
    const token = await main(['reset-password', '--email', ` ${email.toUpperCase()} `], env)
    expect(token).toMatch(/^[\w-]{43}$/)

    const { rows } = await api.query(`select app.use_password_reset($1, 'new') as used`, [hashToken(token)])
    expect(rows).toEqual([{ used: true }])
    const accounts = await admin.query('select password_hash from identity.users where email = $1', [email])
    expect(accounts.rows).toEqual([{ password_hash: 'new' }])
  })

  test('reset-password refuses an unknown email, and never repeats an argument', async () => {
    const wrong: [string[], NodeJS.ProcessEnv, string][] = [
      [['--email', 'planted@example.com'], env, 'No account has that email'],
      [['--email', 'planted'], unreachable, 'email must be an email address'],
      [[], unreachable, '--email is required'],
      [['--email', 'ada@example.com', 'planted'], unreachable, 'Unexpected argument'],
      [['--email', 'ada@example.com', '--planted'], unreachable, 'reset-password accepts --email'],
    ]
    for (const [args, database, message] of wrong) {
      const error: unknown = await main(['reset-password', ...args], database).catch((reason: unknown) => reason)
      expect(describeFailure(error)).toContain(message)
      expect(describeFailure(error)).not.toContain('planted')
    }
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
