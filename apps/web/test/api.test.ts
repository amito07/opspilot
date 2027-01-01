import { expect, test } from 'vitest'
import { ApiFailure, explain, request } from '@/lib/api'
import { safeNext } from '@/lib/next-path'
import { broken, empty, fakeApi, json, refuse } from './fake-api'

const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

test('sends JSON and returns the answer', async () => {
  const api = fakeApi({ 'PUT /v1/things': () => json({ id: 1 }), 'DELETE /v1/things': empty })
  expect(await request('PUT', 'things', { a: 1 })).toEqual({ id: 1 })
  expect(await request('DELETE', 'things')).toBeUndefined()
  expect(api.calls[0]).toMatchObject({ path: '/v1/things', body: { a: 1 } })
  expect(api.calls[0]!.headers.get('content-type')).toBe('application/json')
})

test('turns a refusal into a failure with its field and waiting time', async () => {
  fakeApi({
    'POST /v1/a': () => refuse(400, 'invalid_request', 'name must be short', 'name'),
    'POST /v1/b': () => refuse(429, 'too_many_attempts', 'Wait', undefined, { 'Retry-After': '61' }),
  })
  expect(await failureOf(request('POST', 'a'))).toMatchObject({
    status: 400,
    code: 'invalid_request',
    message: 'name must be short',
    field: 'name',
    retryAfter: null,
  })
  const wait = (await failureOf(request('POST', 'b'))) as ApiFailure
  expect(wait.retryAfter).toBe(61)
  expect(explain(wait)).toContain('2 minutes')
})

test('an answer that is no JSON, and no answer at all, are failures too', async () => {
  fakeApi({
    'GET /v1/html': () => new Response('<h1>Bad gateway</h1>', { status: 502 }),
    'GET /v1/html-ok': () => new Response('<h1>Hello</h1>'),
    'POST /v1/broken': broken,
  })
  expect(await failureOf(request('GET', 'html'))).toMatchObject({ status: 502, code: 'unknown' })
  expect(await failureOf(request('GET', 'html-ok'))).toMatchObject({ code: 'no_answer' })
  const lost = (await failureOf(request('POST', 'broken'))) as ApiFailure
  expect(lost).toBeInstanceOf(ApiFailure)
  expect(lost.code).toBe('no_answer')
})

test('only goes on to pages of this site', () => {
  for (const path of ['/incidents/1?a=b', '/services', '/account']) expect(safeNext(path)).toBe(path)
  const unsafe = ['//evil.example', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)', '/v1/auth/me', '/login', '/\t/evil.example', 'x', '', null]
  for (const path of unsafe) expect(safeNext(path), String(path)).toBe('/incidents')
})
