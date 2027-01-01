import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { PLANTED } from '../redaction/planted-secrets.js'
import { captureOutput, type Http, queryAsAdmin, startApp } from '../test-app.js'
import { log, metric, newSender, send } from './sender.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp, [], { recordsPerMinute: 1_000_000 }))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await app.close()
})

describe.each([
  { kind: 'logs', record: log, table: 'application_logs', other: { message: 'another' } },
  { kind: 'metrics', record: metric, table: 'metric_samples', other: { value: 7 } },
] as const)('$kind', ({ kind, record, table, other }) => {
  const rows = (organizationId: string) =>
    queryAsAdmin<Record<string, unknown>>(`select * from ${table} where organization_id = $1`, [organizationId])

  test('that are sent again are stored once', async () => {
    const { key, organizationId } = await newSender()
    const [first, second, third, fourth] = [record(), record(), record(), record()]
    await send(http, key, kind, [first, second]).expect(202, { accepted: 2, duplicates: 0, rejected: [] })
    await send(http, key, kind, [first, second, third]).expect(202, { accepted: 1, duplicates: 2, rejected: [] })
    await send(http, key, kind, [fourth, fourth]).expect(202, { accepted: 1, duplicates: 1, rejected: [] })
    await send(http, key, kind, [first, 'x']).expect(202, {
      accepted: 0,
      duplicates: 1,
      rejected: [{ index: 1, reason: 'invalid_record' }],
    })
    expect(await rows(organizationId)).toHaveLength(4)
  })

  test('with different event IDs are different records', async () => {
    const { key } = await newSender()
    const same = record()
    await send(http, key, kind, [
      { ...same, eventId: 'a' },
      { ...same, eventId: 'b' },
      { ...same, eventId: null },
      same,
    ]).expect(202, { accepted: 3, duplicates: 1, rejected: [] })
  })

  test('with the same event ID and time are one record, and the first stays', async () => {
    const { key, organizationId } = await newSender()
    const first = record({ eventId: 'order-1' })
    await send(http, key, kind, [first]).expect(202)
    const before = await rows(organizationId)
    await send(http, key, kind, [{ ...first, ...other }]).expect(202, { accepted: 0, duplicates: 1, rejected: [] })
    expect(await rows(organizationId)).toEqual(before)
  })

  test('that differ only in an attribute that is not stored are one record', async () => {
    const { key } = await newSender()
    const same = record()
    const records = ['a', 'b'].map((value) => ({ ...same, attributes: { 'not.listed': value } }))
    await send(http, key, kind, records).expect(202, { accepted: 1, duplicates: 1, rejected: [] })
  })

  test('are told apart by environment and organization', async () => {
    const sender = await newSender()
    const senders = [
      sender,
      await newSender({ organizationId: sender.organizationId, environment: 'staging' }),
      await newSender(),
    ]
    const same = record({ eventId: 'a' })
    for (const { key } of senders) {
      await send(http, key, kind, [same]).expect(202, { accepted: 1, duplicates: 0, rejected: [] })
    }
  })

  test.each(['', 'x'.repeat(201), 5, ['a']])('cannot have the event ID %j', async (eventId) => {
    const { key } = await newSender()
    await send(http, key, kind, [record({ eventId }), record({ eventId: 'x'.repeat(200) })]).expect(202, {
      accepted: 1,
      duplicates: 0,
      rejected: [{ index: 0, reason: 'invalid_event_id' }],
    })
  })
})

test('a batch that is sent again while the first is being stored is stored once', { timeout: 60_000 }, async () => {
  const { key, organizationId } = await newSender()
  for (let round = 1; round <= 10; round++) {
    const records = Array.from({ length: 500 }, () => log())
    // Different orders, which could make the requests wait for each other.
    const orders = [records, records.toReversed(), records.toSorted(() => Math.random() - 0.5), records]
    const answers = await Promise.all(orders.map((order) => send(http, key, 'logs', order)))
    expect(answers.map(({ status }) => status)).toEqual([202, 202, 202, 202])
    const bodies = answers.map(({ body }) => body as { accepted: number; duplicates: number })
    expect(bodies.reduce((sum, { accepted }) => sum + accepted, 0)).toBe(500)
    expect(bodies.reduce((sum, { duplicates }) => sum + duplicates, 0)).toBe(1500)
    await expect(
      queryAsAdmin('select count(*)::int from application_logs where organization_id = $1', [organizationId]),
    ).resolves.toEqual([{ count: round * 500 }])
  }
})

test('logs of the same millisecond keep the order in which they were sent', async () => {
  const { key, organizationId } = await newSender()
  const timestamp = new Date().toISOString()
  const messages = Array.from({ length: 50 }, (_, line) => `at line ${line}`)
  await send(http, key, 'logs', messages.map((message) => log({ timestamp, message }))).expect(202)
  const rows = await queryAsAdmin<{ message: string }>(
    'select message from application_logs where organization_id = $1 order by timestamp, id',
    [organizationId],
  )
  expect(rows.map(({ message }) => message)).toEqual(messages)
})

test('an event ID is stored and logged nowhere', async () => {
  const output = captureOutput()
  const { key, organizationId } = await newSender()
  const ids = [...new Set(PLANTED.map(({ secret }) => secret.slice(0, 200)))]
  const response = await send(http, key, 'logs', ids.map((eventId) => log({ eventId }))).expect(202)
  const rows = await queryAsAdmin<{ row: string }>(
    'select t::text as row from application_logs t where organization_id = $1',
    [organizationId],
  )
  expect(rows).toHaveLength(ids.length)
  const places = [response.text, output.text(), ...rows.map(({ row }) => row)].join('\n')
  // As an index, so that a failure does not print the secret. Bytes show as hexadecimal digits.
  const leaked = ids.flatMap((id, index) =>
    places.includes(id) || places.includes(Buffer.from(id).toString('hex')) ? [index] : [],
  )
  expect(leaked).toEqual([])
})
