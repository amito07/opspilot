import { createServer, type AddressInfo, type Server } from 'node:net'
import { ConsoleLogger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Pool } from 'pg'
import request from 'supertest'
import { afterEach, expect, test, vi } from 'vitest'
import { AppModule } from '../src/app.module.js'
import { PG_POOL } from '../src/database/database.module.js'

const goodUrl = process.env.DATABASE_URL ?? 'postgresql://opspilot:opspilot_dev@127.0.0.1:5435/opspilot_test'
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
    imports: [AppModule.register({ port: 0, databaseUrl })],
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

test('answers within 3 seconds when the database accepts but never replies', async () => {
  captureOutput()
  const server = createServer()
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const { http } = await startApp(withUrl((url) => (url.port = String(port))))
  const started = Date.now()
  await http.get('/ready').expect(503)
  expect(Date.now() - started).toBeLessThan(3000)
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
