import { randomBytes } from 'node:crypto'
import { format } from 'node:util'
import { ConsoleLogger, type Type } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Test } from '@nestjs/testing'
import { Client, type QueryResultRow } from 'pg'
import request from 'supertest'
import { expect, vi } from 'vitest'
import { AppModule } from '../src/app.module.js'
import type { AppConfig } from '../src/config.js'
import { hashPassword } from '../src/auth/password.js'
import type { Role } from '../src/auth/session.js'
import { testUrls } from './test-database.js'

export type Http = ReturnType<typeof request>

/** What the app under test accepts as `Origin`. */
export const WEB_ORIGIN = 'https://web.test'

// Names the app's connections after this test file, because the other files use the same database at the same time.
const APP_NAME = `test-${randomBytes(8).toString('hex')}`
const APP_DATABASE_URL = `${testUrls.api}?application_name=${APP_NAME}`

/** The real app, logging everything. `prepare` runs before it starts, and `config` replaces single settings. */
export async function startApp(
  prepare: (app: NestExpressApplication) => void,
  controllers: Type<unknown>[] = [],
  config: Partial<AppConfig> = {},
): Promise<{ app: NestExpressApplication; http: Http }> {
  const module = await Test.createTestingModule({
    imports: [AppModule.register({ port: 0, databaseUrl: APP_DATABASE_URL, webOrigin: WEB_ORIGIN, recordsPerMinute: 6000, ...config })],
    controllers,
  }).compile()
  const app = module.createNestApplication<NestExpressApplication>({
    logger: new ConsoleLogger(),
    bodyParser: false, // as in main.ts
  })
  prepare(app)
  await app.init()
  return { app, http: request(app.getHttpServer()) }
}

/** Runs one query that bypasses row-level security. */
export async function queryAsAdmin<T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    return (await admin.query<T>(text, values)).rows
  } finally {
    await admin.end()
  }
}

export interface TestUser {
  id: string
  email: string
  name: string
  password: string
}

/** An empty organization. */
export async function addOrganization(name = `test-${randomBytes(8).toString('hex')}`) {
  const [row] = await queryAsAdmin<{ id: string }>('insert into organizations (name) values ($1) returning id', [name])
  return { id: row!.id, name }
}

/** A user without an organization. */
export async function addUser(): Promise<TestUser> {
  const suffix = randomBytes(8).toString('hex')
  const user = { email: `user-${suffix}@example.com`, name: `Ada ${suffix}`, password: `password-${suffix}` }
  const [row] = await queryAsAdmin<{ id: string }>(
    'insert into identity.users (email, name, password_hash) values ($1, $2, $3) returning id',
    [user.email, user.name, await hashPassword(user.password)],
  )
  return { id: row!.id, ...user }
}

/** Gives a user a role in an organization. Without `existing`, it creates the user. */
export async function addMember(organizationId: string, role: Role, existing?: TestUser): Promise<TestUser> {
  const user = existing ?? (await addUser())
  await queryAsAdmin('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [
    organizationId,
    user.id,
    role,
  ])
  return user
}

/** Returns the session cookie, for a `Cookie` header. */
export async function signIn(http: Http, email: string, password: string): Promise<string> {
  const response = await http.post('/v1/auth/login').set('Origin', WEB_ORIGIN).send({ email, password }).expect(200)
  return response.get('Set-Cookie')![0]!.split(';')[0]!
}

/** Waits until `count` queries of the app under test that start like this wait for a lock. */
export async function waitUntilBlocked(start: string, count = 1): Promise<void> {
  await expect
    .poll(
      () =>
        queryAsAdmin(
          `select count(*) = $2 as blocked from pg_stat_activity
           where application_name = $3 and wait_event_type = 'Lock' and starts_with(query, $1)`,
          [start, count, APP_NAME],
        ),
      { timeout: 3000 },
    )
    .toEqual([{ blocked: true }])
}

/** Collects everything the app prints. Undo it with `vi.restoreAllMocks()`. */
export function captureOutput(): { text: () => string } {
  const chunks: string[] = []
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
  }
  // Vitest replaces the console with one that does not write to those streams.
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...values: unknown[]) => {
      chunks.push(format(...values))
    })
  }
  return { text: () => chunks.join('\n') }
}
