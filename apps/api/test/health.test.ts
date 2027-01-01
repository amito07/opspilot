import { randomUUID } from 'node:crypto'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { ConsoleLogger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { sql, type Transaction } from 'kysely'
import { Client, type Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { afterEach, expect, test, vi } from 'vitest'
import { AppModule } from '../src/app.module.js'
import { PG_POOL } from '../src/database/database.module.js'
import type { Database } from '../src/database/schema.js'
import { TenantDatabase } from '../src/database/tenant-database.js'
import { testUrls } from './test-database.js'

const goodUrl = testUrls.api
const downUrl = withUrl((url) => (url.port = '1'))
const badPasswordUrl = withUrl((url) => (url.password = 'wrong-secret-123'))

const apps: INestApplication[] = []
const servers: Server[] = []

function withUrl(change: (url: URL) => void): string {
  const url = new URL(goodUrl)
  change(url)
  return url.toString()
}

async function startApp(databaseUrl: string) {
  const module = await Test.createTestingModule({
    imports: [AppModule.register({ port: 0, databaseUrl, webOrigin: 'https://web.test', recordsPerMinute: 6000 })],
  }).compile()
  const app = module.createNestApplication({ logger: new ConsoleLogger({ logLevels: ['warn', 'error'] }) })
  await app.init()
  apps.push(app)
  return { app, http: request(app.getHttpServer() as Server) }
}

function captureOutput() {
  const chunks: string[] = []
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
  }
  return { text: () => chunks.join('') }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(apps.splice(0).map((app) => app.close()))
  servers.splice(0).forEach((server) => server.close())
})

test('is healthy and ready when the database is up', async () => {
  const { http } = await startApp(goodUrl)
  await http.get('/health').expect(200, { status: 'ok' })
  await http.get('/ready').expect(200, { status: 'ready' })
})

test('is healthy but not ready when the database is down', async () => {
  captureOutput()
  const { http } = await startApp(downUrl)
  await http.get('/health').expect(200)
  const started = Date.now()
  await http.get('/ready').expect(503, { status: 'not_ready' })
  expect(Date.now() - started).toBeLessThan(3000)
})

/** The URL of a server that handles each connection as told. */
async function fakeDatabase(onConnection: (socket: Socket) => void): Promise<string> {
  const server = createServer(onConnection)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return withUrl((url) => (url.port = String(port)))
}

test('answers within 3 seconds when the database accepts but never replies', async () => {
  const output = captureOutput()
  const { http } = await startApp(await fakeDatabase(() => {}))
  const started = Date.now()
  await http.get('/ready').expect(503)
  expect(Date.now() - started).toBeLessThan(3000)
  expect(output.text()).toContain('Database not reachable: CONNECTION_TIMEOUT')
})

test('answers within 3 seconds when the database stops replying after the login', async () => {
  const output = captureOutput()
  // AuthenticationOk and ReadyForQuery, in the Postgres protocol.
  const loggedIn = Buffer.from('R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I', 'latin1')
  const url = await fakeDatabase((socket) => {
    socket.once('data', () => socket.write(loggedIn))
    socket.on('error', () => {})
  })
  const { http } = await startApp(url)
  const started = Date.now()
  await http.get('/ready').expect(503)
  expect(Date.now() - started).toBeLessThan(3000)
  expect(output.text()).toContain('Database not reachable: QUERY_TIMEOUT')
})

test('Postgres stops a statement after 5 seconds', async () => {
  const { app } = await startApp(goodUrl)
  const { rows } = await app.get<Pool>(PG_POOL).query('show statement_timeout')
  expect(rows).toEqual([{ statement_timeout: '5s' }])
})

test('logs the error code but never the password', async () => {
  const output = captureOutput()
  const { http } = await startApp(badPasswordUrl)
  const response = await http.get('/ready').expect(503)
  expect(output.text()).toContain('28P01')
  expect(response.text + output.text()).not.toContain('wrong-secret-123')
})

test('survives losing an idle database connection', async () => {
  captureOutput()
  const { app, http } = await startApp(goodUrl)
  app.get<Pool>(PG_POOL).emit('error', new Error('connection lost'), undefined as never)
  await http.get('/ready').expect(200)
})

// These go through the real module, so that they cover the pool it creates.
type Loss = { trx: Transaction<Database>; client: PoolClient; admin: Client; pid: number; terminate: () => Promise<void> }

async function loseConnectionInUse(lose: (loss: Loss) => Promise<void>) {
  const { app } = await startApp(goodUrl)
  const tenants = app.get(TenantDatabase)
  const pool = app.get<Pool>(PG_POOL)
  const organizationId = randomUUID()
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    let client!: PoolClient
    pool.once('acquire', (acquired: PoolClient) => {
      client = acquired
    })
    await expect(
      tenants.run(organizationId, async (trx) => {
        const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
        const { pid } = rows[0]!
        const terminate = async () => {
          await admin.query('select pg_terminate_backend($1)', [pid])
        }
        await lose({ trx, client, admin, pid, terminate })
      }),
    ).rejects.toThrow()
    // The broken connection has left the pool, so the next run gets a new one.
    await expect.poll(() => pool.totalCount).toBe(0)
    await expect(tenants.run(organizationId, () => Promise.resolve('works'))).resolves.toBe('works')
  } finally {
    await admin.end()
  }
}

test('survives losing a database connection between queries', async () => {
  await loseConnectionInUse(async ({ client, terminate }) => {
    const closed = new Promise((resolve) => client.once('end', resolve))
    await terminate()
    await closed
  })
})

test('survives losing a database connection while a query is running', async () => {
  await loseConnectionInUse(async ({ trx, admin, pid, terminate }) => {
    // Shorter than the pool's 5-second statement timeout, so only the termination can fail it.
    const sleeping = expect(sql`select pg_sleep(0.9)`.execute(trx)).rejects.toMatchObject({ code: '57P01' })
    const asleep = "select 1 from pg_stat_activity where pid = $1 and wait_event = 'PgSleep'"
    await expect.poll(async () => (await admin.query(asleep, [pid])).rowCount, { interval: 10 }).toBe(1)
    await terminate()
    await sleeping
  })
})
