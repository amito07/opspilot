import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'
import { metric, newSender, type Sender, send } from './sender.js'

let app: NestExpressApplication
let http: Http
let sender: Sender

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

beforeEach(async () => {
  sender = await newSender()
  await waitIfDayEnds()
})

afterAll(async () => {
  await app.close()
})

/** The limit starts again at midnight UTC. A test that ran into it would fail for no reason. */
async function waitIfDayEnds() {
  const [row] = await queryAsAdmin<{ seconds: number }>(
    `select extract(epoch from date_trunc('day', now(), 'UTC') + interval '1 day' - now())::float as seconds`,
  )
  if (row!.seconds < 4) await new Promise((resolve) => setTimeout(resolve, row!.seconds * 1000 + 100))
}

/** Series that arrived earlier, on the day that many days ago. */
async function addSeries({ organizationId, serviceId, environmentId }: Sender, count: number, daysAgo = 0) {
  await queryAsAdmin(
    `insert into metric_series (organization_id, service_id, environment_id, timestamp, record_key)
     select $1, $2, $3, date_trunc('day', now(), 'UTC') - $5::int * interval '1 day',
       sha256(number::text::bytea) from generate_series(1, $4::int) number`,
    [organizationId, serviceId, environmentId, count, daysAgo],
  )
}

async function countSeries({ environmentId }: Sender): Promise<number> {
  const [row] = await queryAsAdmin<{ count: number }>(
    `select count(*)::int as count from metric_series
     where environment_id = $1 and timestamp = date_trunc('day', now(), 'UTC')`,
    [environmentId],
  )
  return row!.count
}

const names = (...all: string[]) => all.map((name) => metric({ name }))
const accepted = (count: number) => ({ accepted: count, duplicates: 0, rejected: [] as object[] })

test('name, type, unit and attributes make a series. The value and time do not', async () => {
  const variants = [
    {},
    { value: 5 },
    { timestamp: new Date(Date.now() - 60_000).toISOString() },
    { attributes: { 'not.listed': 'x' } },
    { type: 'delta' },
    { unit: 'ms' },
    { attributes: { 'http.route': '/a' } },
    { attributes: { 'http.route': '/b' } },
    { name: 'pool.max' },
  ]
  await send(http, sender.key, 'metrics', variants.map(metric)).expect(202, accepted(9))
  expect(await countSeries(sender)).toBe(6)
  await send(http, sender.key, 'metrics', variants.map(metric)).expect(202, accepted(9))
  expect(await countSeries(sender)).toBe(6)
})

test('at the limit, known series are stored and only new ones are rejected', async () => {
  await addSeries(sender, 998)
  await send(http, sender.key, 'metrics', names('known')).expect(202, accepted(1))
  await send(http, sender.key, 'metrics', ['x', ...names('new.a', 'new.b', 'known', 'new.b', 'new.a')]).expect(202, {
    accepted: 3,
    duplicates: 0,
    rejected: [
      { index: 0, reason: 'invalid_record' },
      { index: 2, reason: 'too_many_series' },
      { index: 4, reason: 'too_many_series' },
    ],
  })
  await send(http, sender.key, 'metrics', names('known', 'new.a')).expect(202, accepted(2))
  await send(http, sender.key, 'metrics', names('new.c')).expect(202, {
    accepted: 0,
    duplicates: 0,
    rejected: [{ index: 0, reason: 'too_many_series' }],
  })
  expect(await countSeries(sender)).toBe(1000)
  await expect(
    queryAsAdmin(
      `select field, count::int from ingestion_rejections where reason = 'too_many_series' and environment_id = $1`,
      [sender.environmentId],
    ),
  ).resolves.toEqual([{ field: null, count: 3 }])
})

test('the limit is for one environment and one day', async () => {
  await addSeries(sender, 1000, 1)
  await send(http, sender.key, 'metrics', names('a')).expect(202, accepted(1))
  await addSeries(sender, 999)
  await send(http, sender.key, 'metrics', names('b')).expect(202, { rejected: [{ index: 0, reason: 'too_many_series' }], accepted: 0, duplicates: 0 })
  const staging = await newSender({ organizationId: sender.organizationId, environment: 'staging' })
  await send(http, staging.key, 'metrics', names('b')).expect(202, accepted(1))
})

test('batches at the same time cannot go over the limit together', async () => {
  await addSeries(sender, 990)
  const batches = ['a', 'b', 'c', 'd'].map((letter) => names(...[1, 2, 3, 4, 5].map((n) => `${letter}.${n}`)))
  const answers = await Promise.all(batches.map((batch) => send(http, sender.key, 'metrics', batch).expect(202)))
  expect(answers.reduce((sum, { body }) => sum + (body as { accepted: number }).accepted, 0)).toBe(10)
  expect(await countSeries(sender)).toBe(1000)
})
