import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'
import { log, metric, newSender, send } from './sender.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

const rejections = (organizationId: string) =>
  queryAsAdmin<Record<string, unknown>>(
    `select source, reason, field, count::int from ingestion_rejections where organization_id = $1 order by source, reason`,
    [organizationId],
  )

test('counts each reason with the name of the field, and keeps nothing that was sent', async () => {
  const { key, organizationId, serviceId, environmentId } = await newSender()
  const same = log()
  const batch = [
    same,
    same,
    log({ timestamp: 'planted-time' }),
    log({ timestamp: 'planted-time' }),
    log({ severity: 'planted-severity' }),
    log({ 'planted-name': 'planted-value' }),
  ]
  await send(http, key, 'logs', batch).expect(202)
  await send(http, key, 'logs', batch).expect(202)
  await send(http, key, 'metrics', [metric({ timestamp: 'planted-time' })]).expect(202) // without any good record

  expect(await rejections(organizationId)).toEqual([
    { source: 'logs', reason: 'invalid_severity', field: 'severity', count: 2 },
    { source: 'logs', reason: 'invalid_timestamp', field: 'timestamp', count: 4 },
    { source: 'logs', reason: 'unknown_field', field: null, count: 2 },
    { source: 'metrics', reason: 'invalid_timestamp', field: 'timestamp', count: 1 },
  ])
  const rows = await queryAsAdmin<{ row: string }>(
    'select r::text as row from ingestion_rejections r where service_id = $1 and environment_id = $2',
    [serviceId, environmentId],
  )
  expect(rows).toHaveLength(4)
  expect(JSON.stringify(rows)).not.toContain('planted')
})

test('remembers when a reason was first and last seen', async () => {
  const { key, organizationId } = await newSender()
  const times = async () =>
    (
      await queryAsAdmin<{ first: Date; last: Date }>(
        `select first_seen_at as first, last_seen_at as last from ingestion_rejections where organization_id = $1`,
        [organizationId],
      )
    )[0]!
  await send(http, key, 'logs', ['x']).expect(202)
  const before = await times()
  await send(http, key, 'logs', ['x']).expect(202)
  const after = await times()
  expect(after.first).toEqual(before.first)
  expect(after.last.getTime()).toBeGreaterThan(before.last.getTime())
})

test('counts batches at the same time correctly', async () => {
  const { key, organizationId } = await newSender()
  const bad = [log({ severity: 'x' }), log({ timestamp: 'x' }), log({ message: '' }), 'x']
  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, index) => send(http, key, 'logs', index % 2 ? bad : bad.toReversed())),
  )
  expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([202]))
  expect((await rejections(organizationId)).map(({ count }) => count)).toEqual([10, 10, 10, 10])
})

test('a request that is refused as a whole is not counted', async () => {
  const { key, organizationId } = await newSender()
  await send(http, key, 'logs', [log({ environment: 'staging' }), 'x']).expect(403)
  await send(http, key, 'logs', []).expect(400)
  expect(await rejections(organizationId)).toEqual([])
})
