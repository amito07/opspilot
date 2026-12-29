import { expect, test } from 'vitest'
import { filterAttributes } from '../../src/redaction/attributes.js'
import { PLANTED } from './planted-secrets.js'

test('keeps listed attributes and drops the rest', () => {
  expect(
    filterAttributes({
      'http.route': '/payments/{id}',
      'http.response.status_code': 503,
      requestId: 'req_123',
      'http.request.header.authorization': 'Bearer x',
      'db.query.text': 'select 1',
      'user.email': 'a@b.co',
      custom: 1,
    }),
  ).toEqual({ 'http.route': '/payments/{id}', 'http.response.status_code': 503, requestId: 'req_123' })
})

test.each(PLANTED)('removes $name from a listed attribute', ({ text, secret }) => {
  const message = filterAttributes({ 'exception.message': `before ${text}` })['exception.message']
  expect(message).toMatch(/^before /)
  expect(message).not.toContain(secret)
})

test('replaces IDs and drops the query in url.path', () => {
  expect(filterAttributes({ 'url.path': '/users/8412?t=x' })).toEqual({ 'url.path': '/users/{id}' })
})

test('replaces IDs that look like a file name in url.path', () => {
  expect(filterAttributes({ 'url.path': '/invite/0123456789abcdefplanted.json' })).toEqual({
    'url.path': '/invite/{id}',
  })
})

test('drops listed attributes holding an object, array or null', () => {
  expect(filterAttributes({ 'http.route': { a: 1 }, 'error.type': ['x'], 'host.name': null })).toEqual({})
})

test('drops a number that would be scrubbed as text, or that JSON cannot hold', () => {
  const cards = { requestId: 4111111111111111, 'thread.name': -4111111111111111 }
  const notFinite = { 'server.port': Infinity, 'host.name': -Infinity, 'error.type': NaN }
  const kept = { 'http.response.status_code': 503, 'service.version': 1.25, 'logger.name': 0 }
  expect(filterAttributes({ ...cards, ...notFinite, ...kept })).toEqual(kept)
})

test('ignores special property names', () => {
  const input = JSON.parse('{"__proto__":{"error.type":"inherited"},"constructor":"x"}') as Record<string, unknown>
  expect(filterAttributes(input)).toEqual({})
  expect(filterAttributes(Object.create({ 'error.type': 'inherited' }) as Record<string, unknown>)).toEqual({})
})
