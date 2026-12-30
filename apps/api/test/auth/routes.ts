/**
 * Every route of the app. Read a change to this list as a change to who may do what. It lives apart from the tests
 * so that the tests of the audit log can use it too.
 */
export const ROUTES = {
  'GET /health': 'public',
  'GET /ready': 'public',
  'POST v1/auth/login': 'public',
  'POST v1/auth/logout': 'signed-in',
  'GET v1/auth/me': 'signed-in',
  'POST v1/auth/active-organization': 'signed-in',
  'GET v1/organization': 'viewer',
  'PATCH v1/organization': 'admin',
  'GET v1/members': 'admin',
  'PATCH v1/members/:id': 'admin',
  'DELETE v1/members/:id': 'admin',
  'POST v1/members/:id/password-reset': 'admin',
  'POST v1/password-resets/:token': 'public',
  'POST v1/invites': 'admin',
  'POST v1/invites/:token/accept': 'public',
  'GET v1/audit-events': 'admin',
  'GET v1/services': 'viewer',
  'POST v1/services': 'admin',
  'GET v1/services/:id': 'viewer',
  'PATCH v1/services/:id': 'admin',
  'POST v1/services/:id/environments': 'admin',
  'POST v1/services/:id/credentials': 'admin',
  'GET v1/services/:id/credentials': 'admin',
  'POST v1/credentials/:id/revoke': 'admin',
  'POST v1/ingestion/logs': 'credential',
  'POST v1/ingestion/metrics': 'credential',
}
