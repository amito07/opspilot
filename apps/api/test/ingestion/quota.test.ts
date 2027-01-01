import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { configureApp } from '../../src/http/configure-app.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'
import { log, metric, newSender, type Sender, send } from './sender.js'

const LIMIT = 500

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp, [], { recordsPerMinute: LIMIT }))
})

afterAll(async () => {
  await app.close()
})

const logs = (count: number) => Array.from({ length: count }, () => log())
const QUOTA_EXCEEDED = {
  error: { code: 'quota_exceeded', message: 'This credential has reached its limit of records per minute' },
}

/** Sets what was counted. Uses the next minute unless told otherwise, so that a minute ending now changes nothing. */
async function setUsage({ organizationId, credentialId }: Sender, records: number, start = `'1 minute'::interval`) {
  await queryAsAdmin(
    `insert into ingestion_usage (organization_id, credential_id, window_start, records, last_used_at)
     values ($1, $2, date_trunc('minute', now()) + ${start}, $3, now() - interval '1 day')`,
    [organizationId, credentialId, records],
  )
}

async function counted({ credentialId }: Sender): Promise<number | undefined> {
  const [row] = await queryAsAdmin<{ records: number }>('select records from ingestion_usage where credential_id = $1', [
    credentialId,
  ])
  return row?.records
}

async function storedRows({ organizationId }: Sender): Promise<number> {
  const [row] = await queryAsAdmin<{ count: number }>(
    'select count(*)::int as count from application_logs where organization_id = $1',
    [organizationId],
  )
  return row!.count
}

test('refuses the batch that goes over the limit, and neither stores nor counts it', async () => {
  const sender = await newSender()
  await setUsage(sender, 0)
  await send(http, sender.key, 'logs', logs(300)).expect(202)
  const refused = await send(http, sender.key, 'logs', logs(201)).expect(429, QUOTA_EXCEEDED)
  expect(refused.get('Retry-After')).toMatch(/^[1-9]\d{0,2}$/)
  expect(Number(refused.get('Retry-After'))).toBeLessThanOrEqual(120)
  expect(await counted(sender)).toBe(300)
  await send(http, sender.key, 'logs', logs(200)).expect(202)
  await send(http, sender.key, 'logs', logs(1)).expect(429)
  expect(await storedRows(sender)).toBe(500)
})

test('a new minute starts from zero', async () => {
  const sender = await newSender()
  await setUsage(sender, LIMIT, `'-1 minute'::interval`)
  await send(http, sender.key, 'logs', logs(LIMIT)).expect(202)
  expect(await counted(sender)).toBe(LIMIT)
})

test('a clock that was set back blocks nobody for long', async () => {
  const sender = await newSender()
  await setUsage(sender, LIMIT, `'1 hour'::interval`)
  await send(http, sender.key, 'logs', logs(1)).expect(202)
})

test('the first batch ever is counted', async () => {
  const sender = await newSender()
  await send(http, sender.key, 'logs', logs(7)).expect(202)
  expect(await counted(sender)).toBe(7)
})

test('counts every kind of record, also rejected and repeated ones', async () => {
  const sender = await newSender()
  await setUsage(sender, 0)
  const same = log()
  await send(http, sender.key, 'logs', [same, same, 'x']).expect(202)
  await send(http, sender.key, 'metrics', [metric(), metric()]).expect(202)
  expect(await counted(sender)).toBe(5)
})

test('batches at the same time cannot go over the limit together', async () => {
  const sender = await newSender()
  await setUsage(sender, 0)
  const answers = await Promise.all(Array.from({ length: 10 }, () => send(http, sender.key, 'logs', logs(100))))
  expect(answers.filter(({ status }) => status === 202)).toHaveLength(5)
  expect(answers.filter(({ status }) => status === 429)).toHaveLength(5)
  expect(await storedRows(sender)).toBe(500)
})

test('another credential for the same service has its own limit', async () => {
  const sender = await newSender()
  const other = await newSender({ organizationId: sender.organizationId })
  await setUsage(sender, LIMIT)
  await send(http, sender.key, 'logs', logs(1)).expect(429)
  await send(http, other.key, 'logs', logs(1)).expect(202)
})

test('a request that is refused as a whole counts nothing', async () => {
  const sender = await newSender({ capabilities: ['logs'] })
  await send(http, sender.key, 'logs', []).expect(400)
  await send(http, sender.key, 'logs', logs(501)).expect(400)
  await send(http, sender.key, 'metrics', [metric()]).expect(403)
  await send(http, sender.key, 'logs', [log({ serviceId: randomUUID() })]).expect(403)
  expect(await counted(sender)).toBeUndefined()
})

test('the limit comes from the settings', () => {
  const load = (value?: string) =>
    loadConfig({ DATABASE_URL: 'postgresql://x', INGESTION_RECORDS_PER_MINUTE: value }).recordsPerMinute
  expect([undefined, '', '500', '1000000'].map(load)).toEqual([6000, 6000, 500, 1_000_000])
  for (const value of ['0', '499', '1000001', '600.5', 'x']) {
    expect(() => load(value)).toThrow('INGESTION_RECORDS_PER_MINUTE must be 500-1000000')
  }
})
