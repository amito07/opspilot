import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { parseDeployment } from '../../src/ingestion/records.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'
import { log, newSender, send } from './sender.js'

const NOW = new Date('2027-01-01T12:00:00Z')
const DEPLOYMENT = { timestamp: '2027-01-01T11:00:00Z', version: 'v2.3.1' }
// Built from pieces so that secret scanners ignore this file.
const TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

const deployment = (changes: object = {}) => ({ timestamp: new Date().toISOString(), version: 'v2.3.1', ...changes })
const stored = (organizationId: string) =>
  queryAsAdmin('select * from deployment_events where organization_id = $1 order by id', [organizationId])

test('normalizes a deployment', () => {
  const recordKey = expect.any(Buffer) as Buffer
  const timestamp = new Date('2027-01-01T11:00:00Z')
  expect(parseDeployment(DEPLOYMENT, NOW)).toEqual({
    record: { timestamp, version: 'v2.3.1', status: 'succeeded', description: null, recordKey },
  })
  const full = { ...DEPLOYMENT, status: 'rolled_back', description: 'by ada@example.com, password=hunter2', eventId: 'd1' }
  expect(parseDeployment({ ...full, serviceId: 'x', environment: 'y' }, NOW)).toEqual({
    record: {
      timestamp,
      version: 'v2.3.1',
      status: 'rolled_back',
      description: 'by [redacted:email], password=[redacted:secret]',
      recordKey,
    },
  })
})

test.each([
  { version: 'x'.repeat(200) },
  { version: '2027.1.1+build.5' },
  { version: '3a51b73f0c9d4e8ba2c65d7e8f9012b3c4d5e6f7' },
  { version: 'release 12 (hotfix)' },
  { status: 'started' },
  { status: 'failed' },
  { status: null },
  { description: 'x '.repeat(500) },
  { description: null },
  { timestamp: '2026-12-31T12:00:00Z' },
])('accepts %j', (changes) => {
  expect(parseDeployment({ ...DEPLOYMENT, ...changes }, NOW)).toHaveProperty('record')
})

test.each([
  ['invalid_version', { version: undefined }],
  ['invalid_version', { version: '' }],
  ['invalid_version', { version: '  ' }],
  ['invalid_version', { version: 2 }],
  ['invalid_version', { version: 'x'.repeat(201) }],
  ['invalid_version', { version: TOKEN }],
  ['invalid_status', { status: 'done' }],
  ['invalid_status', { status: 'Succeeded' }],
  ['invalid_status', { status: 1 }],
  ['invalid_description', { description: 5 }],
  ['invalid_description', { description: 'x'.repeat(1001) }],
  ['unknown_field', { attributes: {} }],
  ['unknown_field', { commit: 'abc' }],
  ['invalid_event_id', { eventId: '' }],
  ['invalid_timestamp', { timestamp: 'now' }],
  ['timestamp_too_old', { timestamp: '2026-12-31T11:59:59Z' }],
  ['timestamp_in_future', { timestamp: '2027-01-01T12:05:01Z' }],
])('rejects as %s: %j', (reason, changes) => {
  expect(parseDeployment({ ...DEPLOYMENT, ...changes }, NOW)).toEqual({ reason })
})

test('stores deployments under the credential’s place, and each once', async () => {
  const { key, organizationId, serviceId, environmentId } = await newSender()
  const first = deployment({ status: 'failed', description: `token ${TOKEN}` })
  await send(http, key, 'deployments', [first, 'x', deployment({ version: 'v2.3.0' })]).expect(202, {
    accepted: 2,
    duplicates: 0,
    rejected: [{ index: 1, reason: 'invalid_record' }],
  })
  await send(http, key, 'deployments', [first]).expect(202, { accepted: 0, duplicates: 1, rejected: [] })
  const place = { organization_id: organizationId, service_id: serviceId, environment_id: environmentId }
  const rows = await stored(organizationId)
  expect(rows).toMatchObject([
    { ...place, timestamp: new Date(first.timestamp), version: 'v2.3.1', status: 'failed' },
    { ...place, version: 'v2.3.0', status: 'succeeded', description: null },
  ])
  expect(JSON.stringify(rows)).not.toContain(TOKEN)
})

test('needs the capability, and counts for the same limit as logs', async () => {
  const without = await newSender({ capabilities: ['logs', 'metrics'] })
  await send(http, without.key, 'deployments', [deployment()]).expect(403)

  const sender = await newSender()
  await send(http, sender.key, 'logs', [log()]).expect(202)
  await queryAsAdmin(
    `update ingestion_usage set records = 5999, window_start = date_trunc('minute', now()) + interval '1 minute'
     where credential_id = $1`,
    [sender.credentialId],
  )
  await send(http, sender.key, 'deployments', [deployment(), deployment()]).expect(429)
  await send(http, sender.key, 'deployments', [deployment()]).expect(202)
  await send(http, sender.key, 'logs', [log()]).expect(429)
})
