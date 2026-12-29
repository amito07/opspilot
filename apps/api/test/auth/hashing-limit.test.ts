import type { Argon2Parameters } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { hashPassword, UNKNOWN_PASSWORD_HASH, verifyPassword } from '../../src/auth/password.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { configureApp } from '../../src/http/configure-app.js'
import { createCredential } from '../../src/operator/operator.js'
import {
  addMember,
  addOrganization,
  addUser,
  captureOutput,
  type Http,
  queryAsAdmin,
  signIn,
  startApp,
  WEB_ORIGIN,
} from '../test-app.js'
import { testUrls } from '../test-database.js'

const PASSWORD = 'correct horse battery'
// Two that run and 20 that wait.
const PLACES = 22

type Done = (error: Error | null, key: Buffer) => void

// Still the real hashing, but it is counted, and a test can hold it up or make it fail.
const hashing = vi.hoisted(() => ({
  running: 0,
  most: 0,
  failure: null as Error | null,
  gate: Promise.resolve(),
}))
vi.mock('node:crypto', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:crypto')>()
  const argon2 = (algorithm: 'argon2id', parameters: Argon2Parameters, done: Done) => {
    hashing.running++
    hashing.most = Math.max(hashing.most, hashing.running)
    const finish: Done = (error, key) => {
      hashing.running--
      done(error ?? hashing.failure, key)
    }
    void hashing.gate.then(() => original.argon2(algorithm, parameters, finish))
  }
  return { ...original, argon2 }
})

const operatorPool = new Pool({ connectionString: testUrls.migrator })
let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
  // One port for all requests, because this file sends many at once.
  await app.listen(0, '127.0.0.1')
})

afterEach(() => {
  vi.restoreAllMocks()
  hashing.failure = null
})

afterAll(async () => {
  await Promise.all([app.close(), operatorPool.end()])
})

function post(path: string, body: object, cookie = '') {
  return http.post(`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

/** Takes every place while `work` runs. */
async function whileFull(work: () => Promise<void>): Promise<void> {
  let open = () => {}
  hashing.gate = new Promise((resolve) => (open = resolve))
  const held = Promise.all(Array.from({ length: PLACES }, () => hashPassword(PASSWORD)))
  try {
    await work()
  } finally {
    open()
    await held
  }
}

test('never hashes more than two passwords at once', async () => {
  hashing.most = 0
  const hashes = Array.from({ length: 10 }, () => hashPassword(PASSWORD))
  const checks = Array.from({ length: 10 }, () => verifyPassword(PASSWORD, UNKNOWN_PASSWORD_HASH))
  await Promise.all([...hashes, ...checks])
  expect(hashing.most).toBe(2)
})

test('answers 503 with Retry-After when the queue is full, and counts no login attempt', async () => {
  const organization = await addOrganization()
  const admin = await addMember(organization.id, 'admin')
  const user = await addMember(organization.id, 'viewer')
  const cookie = await signIn(http, admin.email, admin.password)
  const invite = await post('invites', { email: `new-${user.email}`, role: 'viewer' }, cookie).expect(201)
  const [member] = await queryAsAdmin<{ id: string }>('select id from organization_members where user_id = $1', [user.id])
  const reset = await post(`members/${member!.id}/password-reset`, {}, cookie).expect(201)
  const inviteToken = (invite.body as { token: string }).token
  const resetToken = (reset.body as { token: string }).token

  await whileFull(async () => {
    const requests: [string, object][] = [
      ['auth/login', { email: `nobody-${user.email}`, password: PASSWORD }],
      [`invites/${inviteToken}/accept`, { name: 'Ada', password: PASSWORD }],
      [`password-resets/${resetToken}`, { password: PASSWORD }],
      // More often than the login limit allows.
      ...Array.from({ length: 12 }, (): [string, object] => ['auth/login', { email: user.email, password: user.password }]),
    ]
    for (const [path, body] of requests) {
      const response = await post(path, body).timeout(3000).expect(503)
      expect(response.body).toEqual({ error: { code: 'busy', message: 'Too many requests at once. Try again shortly' } })
      expect(response.get('Retry-After')).toBe('1')
    }
  })
  // The refusals used up nothing.
  await signIn(http, user.email, user.password)
  await post(`invites/${inviteToken}/accept`, { name: 'Ada', password: PASSWORD }).expect(200)
  await post(`password-resets/${resetToken}`, { password: PASSWORD }).expect(204)
})

test('a failed hash frees its place', async () => {
  captureOutput()
  hashing.failure = new Error('out of memory')
  for (let attempt = 0; attempt <= PLACES; attempt++) {
    await expect(hashPassword(PASSWORD)).rejects.toThrow('out of memory')
    await post('auth/login', { email: `nobody-${attempt}@example.com`, password: PASSWORD }).expect(500)
  }
  hashing.failure = null
  const user = await addUser()
  await signIn(http, user.email, user.password)
})

test('a login flood does not hold up ingestion or new database connections', { timeout: 60_000 }, async () => {
  const { id: organizationId } = await addOrganization()
  const key = await createCredential(new TenantDatabase(operatorPool), {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['logs'],
  })
  const records = [{ timestamp: new Date().toISOString(), severity: 'error', message: 'pool exhausted' }]
  // Has no database connection yet, and shares the threads of this process.
  const fresh = await startApp(configureApp)

  let flooding = true
  let sent = 0
  const flood = Array.from({ length: 200 }, async () => {
    while (flooding) {
      await post('auth/login', { email: `flood-${sent++}@example.com`, password: PASSWORD })
    }
  })
  try {
    await expect.poll(() => sent, { timeout: 20_000 }).toBeGreaterThan(200)
    const startedAt = performance.now()
    const [stored, ready] = await Promise.all([
      http
        .post('/v1/ingestion/logs')
        .set('Authorization', `Bearer ${key}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        // Sends the bytes as they are, instead of as JSON.
        .serialize((data: unknown) => data as string)
        .send(gzipSync(JSON.stringify({ records }))),
      fresh.http.get('/ready'),
    ])
    expect([stored.status, ready.status]).toEqual([202, 200])
    // Far more than it takes, for a slow computer. Without the limit, each step waits for every hash before it.
    expect(performance.now() - startedAt).toBeLessThan(5000)
  } finally {
    flooding = false
    await Promise.all(flood)
    await fresh.app.close()
  }
})
