// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { DELETE, GET, POST } from '@/app/v1/[...path]/route'

let server: Server
let seen: { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }[] = []
let answer = (response: ServerResponse) => void response.end('{}')

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body })
      answer(response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(() => {
  seen = []
  answer = (response) => void response.end('{}')
  vi.unstubAllEnvs()
})

afterAll(() => server.close())

const useServer = () => vi.stubEnv('API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
const request = (path: string, init?: RequestInit) => new Request(`http://localhost:3000${path}`, init)

test('passes on the request with only the headers that the API needs', async () => {
  useServer()
  const expected = {
    accept: 'application/json',
    'content-type': 'application/json',
    cookie: '__Host-opspilot_session=abc',
    'idempotency-key': 'key',
    origin: 'http://localhost:3000',
    'x-organization-id': '01900000-0000-7000-8000-00000000000a',
  }
  const headers = { ...expected, authorization: 'Bearer planted', 'x-forwarded-for': '1.2.3.4' }
  await POST(request('/v1/a%2Fb/accept?x=%2F&x=2', { method: 'POST', headers, body: '{"name":"Ada é"}' }))
  expect(seen).toMatchObject([{ method: 'POST', url: '/v1/a%2Fb/accept?x=%2F&x=2', headers: expected, body: '{"name":"Ada é"}' }])
  expect(seen[0]!.headers).not.toHaveProperty('authorization')
  expect(seen[0]!.headers).not.toHaveProperty('x-forwarded-for')
})

test('returns the status, both cookies and only the headers that the page needs', async () => {
  useServer()
  answer = (response) => {
    response.writeHead(429, [
      ['Set-Cookie', 'a=1; Path=/'],
      ['Set-Cookie', 'b=2; Path=/'],
      ['Retry-After', '7'],
      ['Cache-Control', 'no-store'],
      ['Content-Type', 'application/json; charset=utf-8'],
      ['X-Powered-By', 'planted'],
    ] as unknown as string[])
    response.end('{"error":{}}')
  }
  const response = await GET(request('/v1/auth/me'))
  expect(response.status).toBe(429)
  expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
  expect(response.headers.get('retry-after')).toBe('7')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.has('x-powered-by')).toBe(false)
  expect(await response.json()).toEqual({ error: {} })
})

test('returns an answer without a body', async () => {
  useServer()
  answer = (response) => {
    response.statusCode = 204
    response.end()
  }
  const response = await DELETE(request('/v1/members/1', { method: 'DELETE' }))
  expect([response.status, await response.text()]).toEqual([204, ''])
  expect(seen[0]!.body).toBe('')
})

test('says that the API cannot be reached, without its address', async () => {
  vi.stubEnv('API_URL', 'http://127.0.0.1:1')
  const response = await GET(request('/v1/auth/me'))
  expect(response.status).toBe(502)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const text = await response.text()
  expect(JSON.parse(text)).toMatchObject({ error: { code: 'api_unreachable' } })
  expect(text).not.toContain('127.0.0.1')
})

test('leaves telemetry to the API itself', async () => {
  useServer()
  for (const path of ['/v1/ingestion/logs', '/v1/integrations/test', '/v1/%69ngestion/logs', '/v1/%']) {
    expect((await POST(request(path, { method: 'POST', body: '{}' }))).status, path).toBe(404)
  }
  expect(seen).toEqual([])
})

test('refuses a body over 1 MB, whether or not it says how long it is', async () => {
  useServer()
  const allowed = 'x'.repeat(1_048_576)
  expect((await POST(request('/v1/incidents', { method: 'POST', body: allowed }))).status).toBe(200)
  const stream = new Blob([`${allowed}x`]).stream()
  for (const body of [`${allowed}x`, stream]) {
    const init = { method: 'POST', body, duplex: 'half' } as RequestInit
    expect((await POST(request('/v1/incidents', init))).status).toBe(413)
  }
  expect(seen).toHaveLength(1)
})
