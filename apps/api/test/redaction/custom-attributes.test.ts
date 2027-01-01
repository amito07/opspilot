import { expect, test } from 'vitest'
import { filterAttributes } from '../../src/redaction/attributes.js'
import { isAllowedName } from '../../src/redaction/custom-attributes.js'
import { PLANTED } from './planted-secrets.js'

test.each(['tenant.plan', 'cart.size', 'feature_flag', 'build-id', 'shipping.zone', 'passenger.count', 'author', 'cache.key', 'A', 'x'.repeat(64), 'exception.stacktrace'])(
  'allows %s',
  (name) => expect(isAllowedName(name)).toBe(true),
)

test.each([
  'http.request.header.authorization', 'proxy-authorization', 'cookie', 'Set_Cookie', 'db.password', 'PASSWD', 'user.pwd',
  'passphrase', 'pass.code', 'client_secret', 'access-token', 'token.count', 'credentials', 'x-api-key', 'apiKey',
  'private.key', 'session.id', 'jwt', 'bearer', 'x-signature', 'DB.Statement', 'sql', 'db.query.text',
  'db.query.parameter.0', 'db.operation.parameter.id', 'http.request.body.text', 'responseBody', 'http.response.header.x',
  'url.full', 'url.query', 's.e.c.r.e.t', 'db.pass', 'user.pass', 'smtpPass', 'pw', 'access_key', 'access.key',
  'signing_key', 'encryption.key', 'passkey', 'otp', 'user.pin', 'userPin', 'card.cvv', 'user.ssn', 'proxy.auth',
  'http.request.payload', 'http.request.content', 'db.params',
])('never allows %s', (name) => expect(isAllowedName(name)).toBe(false))

test.each(['', ' ', '__proto__', '1st', '.a', 'a b', 'a/b', 'é', 'a\n', 'x'.repeat(65), 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'])(
  'refuses %j as a name',
  (name) => expect(isAllowedName(name)).toBe(false),
)

test('keeps the extra names next to the listed ones', () => {
  const input = { 'tenant.plan': 'pro', 'http.route': '/pay', 'cart.size': 3, other: 'x' }
  expect(filterAttributes(input, ['tenant.plan', 'cart.size', 'not.sent'])).toEqual({
    'tenant.plan': 'pro',
    'http.route': '/pay',
    'cart.size': 3,
  })
})

test('ignores a name that was allowed before the fixed list forbade it', () => {
  expect(filterAttributes({ 'db.password': 'x', 'tenant.plan': 'pro' }, ['db.password', 'tenant.plan'])).toEqual({
    'tenant.plan': 'pro',
  })
})

test.each(PLANTED)('removes $name from an extra attribute', ({ text, secret }) => {
  expect(JSON.stringify(filterAttributes({ 'tenant.plan': text }, ['tenant.plan']))).not.toContain(secret)
})
