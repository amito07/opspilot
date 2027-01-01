import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { gzipSync } from 'node:zlib'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client, escapeIdentifier, Pool } from 'pg'
import type request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import type { Capability } from '../../src/credentials/capabilities.js'
import { createKey, parseKey } from '../../src/credentials/credential-key.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { configureApp } from '../../src/http/configure-app.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { randomName } from '../isolation/fixtures.js'
import { PLANTED } from '../redaction/planted-secrets.js'
import { captureOutput, startApp } from '../test-app.js'
import { testUrls } from '../test-database.js'

const LOGS = '/v1/ingestion/logs'
const METRICS = '/v1/ingestion/metrics'
const MAX_BODY = 1_048_576

const admin = new Client({ connectionString: testUrls.admin })
const operatorPool = new Pool({ connectionString: testUrls.migrator })
const operator = new TenantDatabase(operatorPool)

let app: NestExpressApplication
let http: ReturnType<typeof request>
let lastRequest: unknown
// Called for every request once its body has been read.
let onRequest = () => {}

beforeAll(async () => {
  await admin.connect()
  ;({ app, http } = await startApp((created) => {
    configureApp(created)
    created.use((received: unknown, _response: unknown, next: () => void) => {
      lastRequest = received
      onRequest()
      next()
    })
  }))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await Promise.all([app.close(), admin.end(), operatorPool.end()])
})

/** A credential for a new organization, and the ids behind it. */
async function newSender(options: { capabilities?: Capability[]; expiresAt?: Date } = {}) {
  const organizationId = await createOrganization(operator, randomName())
  const key = await createCredential(operator, {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['logs', 'metrics', 'deployments'],
    ...options,
  })
  const { rows } = await admin.query<{ service_id: string; environment_id: string }>(
    'select service_id, environment_id from integration_credentials where organization_id = $1',
    [organizationId],
  )
  return { organizationId, key, serviceId: rows[0]!.service_id, environmentId: rows[0]!.environment_id }
}

function log(changes: Record<string, unknown> = {}) {
  return { timestamp: new Date().toISOString(), severity: 'error', message: 'connection pool exhausted', ...changes }
}

function metric(changes: Record<string, unknown> = {}) {
  return { timestamp: new Date().toISOString(), name: 'http.server.duration', type: 'gauge', value: 12.5, ...changes }
}

function send(key: string, body: object, path = LOGS) {
  return http.post(path).set('Authorization', `Bearer ${key}`).send(body)
}

async function stored(table: 'application_logs' | 'metric_samples', organizationId: string) {
  const { rows } = await admin.query<Record<string, unknown>>(
    `select * from ${table} where organization_id = $1 order by id`,
    [organizationId],
  )
  return rows
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

test('stores logs under the credential’s organization, service and environment', async () => {
  const { organizationId, serviceId, environmentId, key } = await newSender()
  const timestamp = new Date().toISOString()
  const record = log({
    timestamp,
    traceId: 'A'.repeat(32),
    spanId: 'b'.repeat(16),
    attributes: { 'http.route': '/pay', 'user.note': 'dropped' },
  })
  const response = await send(key, { records: [record] }).expect(202)

  expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [] })
  expect(await stored('application_logs', organizationId)).toEqual([
    {
      id: expect.any(String) as string,
      organization_id: organizationId,
      service_id: serviceId,
      environment_id: environmentId,
      record_key: expect.any(Buffer) as Buffer,
      timestamp: new Date(timestamp),
      severity: 'ERROR',
      message: 'connection pool exhausted',
      trace_id: 'a'.repeat(32),
      span_id: 'b'.repeat(16),
      attributes: { 'http.route': '/pay' },
      received_at: expect.any(Date) as Date,
    },
  ])
})

test('stores metrics', async () => {
  const { organizationId, serviceId, environmentId, key } = await newSender()
  const records = [metric({ unit: 'ms', attributes: { 'http.route': '/pay' } }), metric({ type: 'delta', value: 3 })]
  const response = await send(key, { records }, METRICS).expect(202)

  expect(response.body).toEqual({ accepted: 2, duplicates: 0, rejected: [] })
  const place = { organization_id: organizationId, service_id: serviceId, environment_id: environmentId }
  const name = 'http.server.duration'
  expect(await stored('metric_samples', organizationId)).toMatchObject([
    { ...place, name, type: 'gauge', value: 12.5, unit: 'ms', attributes: { 'http.route': '/pay' } },
    { ...place, name, type: 'delta', value: 3, unit: null, attributes: {} },
  ])
})

test('stores good records and reports bad ones by index', async () => {
  const { organizationId, key } = await newSender()
  const records = [log({ message: 'first' }), log({ severity: 'loud' }), log({ message: 'third' })]
  const response = await send(key, { records }).expect(202)

  expect(response.body).toEqual({ accepted: 2, duplicates: 0, rejected: [{ index: 1, reason: 'invalid_severity' }] })
  expect(await stored('application_logs', organizationId)).toMatchObject([{ message: 'first' }, { message: 'third' }])
})

test('accepts a batch without any good record', async () => {
  const { organizationId, key } = await newSender()
  const response = await send(key, { records: ['x', null] }).expect(202)
  expect(response.body).toEqual({
    accepted: 0,
    duplicates: 0,
    rejected: [
      { index: 0, reason: 'invalid_record' },
      { index: 1, reason: 'invalid_record' },
    ],
  })
  expect(await stored('application_logs', organizationId)).toEqual([])
})

test('keeps simultaneous organizations apart', async () => {
  // Not their IDs: in rare cases, one contains what looks like a card number and is scrubbed.
  const names = ['first', 'second']
  const senders = await Promise.all([newSender(), newSender()])
  await Promise.all(
    Array.from({ length: 20 }, (_, batch) => {
      const { key } = senders[batch % 2]!
      const message = `from the ${names[batch % 2]}`
      return send(key, { records: ['a', 'b'].map((id) => log({ message, eventId: `${batch}${id}` })) }).expect(202)
    }),
  )
  for (const [index, { organizationId, serviceId }] of senders.entries()) {
    const rows = await stored('application_logs', organizationId)
    expect(rows).toHaveLength(20)
    expect(new Set(rows.map((row) => row.service_id))).toEqual(new Set([serviceId]))
    expect(new Set(rows.map((row) => row.message))).toEqual(new Set([`from the ${names[index]}`]))
  }
})

test('answers a small request while large batches are still being read', { timeout: 60_000 }, async () => {
  const [large, small] = await Promise.all([newSender(), newSender()])
  const BATCHES = 4
  // Slow to scrub, and short enough that reading one record of every batch takes only a moment.
  const records = Array.from({ length: 100 }, () => log({ message: 'cookie:a '.repeat(440) }))

  // The small request starts when every large body has arrived, but no record of the last one has been read.
  const allArrived = new Promise<void>((resolve) => {
    let arrived = 0
    onRequest = () => {
      if (++arrived === BATCHES) resolve()
    }
  })
  const flood = Promise.all(Array.from({ length: BATCHES }, () => send(large.key, { records }).expect(202)))
  await allArrived

  const started = performance.now()
  const elapsed = () => performance.now() - started
  const [smallTime, largeTime] = await Promise.all([
    send(small.key, { records: [log()] }).expect(202).then(elapsed),
    flood.then(elapsed),
  ])
  // Compared with each other, because both take longer on a slow machine.
  expect(smallTime).toBeLessThan(largeTime / 2)
})

describe('the credential', () => {
  const headers: Record<string, () => Promise<string | undefined>> = {
    missing: () => Promise.resolve(undefined),
    malformed: () => Promise.resolve('Bearer not-a-key'),
    unknown: () => Promise.resolve(`Bearer ${createKey().key}`),
    'wrong secret': async () => `Bearer ${(await newSender()).key.slice(0, -43)}${createKey().key.slice(-43)}`,
    expired: async () => `Bearer ${(await newSender({ expiresAt: new Date(Date.now() - 60_000) })).key}`,
    revoked: async () => {
      const { key } = await newSender()
      await admin.query('update integration_credentials set revoked_at = now() where key_id = $1', [
        parseKey(key)!.keyId,
      ])
      return `Bearer ${key}`
    },
  }

  test.each(Object.keys(headers))('answers 401 invalid_credential when the credential is %s', async (cause) => {
    const header = await headers[cause]!()
    const sending = http.post(LOGS).send({ records: [log()] })
    if (header) sending.set('Authorization', header)
    const response = await sending.expect(401)
    // The same exact text for every cause.
    expect(response.text).toBe(
      '{"error":{"code":"invalid_credential","message":"A valid ingestion credential is required"}}',
    )
  })

  test('is checked before the shape of the body', async () => {
    await http.post(LOGS).send({ extra: 1 }).expect(401)
  })

  test('answers 403 missing_capability for metrics with a logs-only credential', async () => {
    const { organizationId, key } = await newSender({ capabilities: ['logs'] })
    const response = await send(key, { records: [metric()] }, METRICS).expect(403)
    expect(response.body).toEqual(errorBody('missing_capability'))
    expect(await stored('metric_samples', organizationId)).toEqual([])
    await send(key, { records: [log()] }).expect(202)
  })

  test('does not stay on the request', async () => {
    const { key } = await newSender()
    await send(key, { records: [log()] }).expect(202)
    const { headers, rawHeaders, credential } = lastRequest as Record<string, unknown>
    expect(credential).toBeDefined()
    expect(inspect({ headers, rawHeaders, credential }, { depth: null })).not.toContain(key)
  })
})

describe('the scope', () => {
  const places = ['the envelope', 'a record'] as const

  function bodyWith(place: (typeof places)[number], fields: Record<string, unknown>) {
    return place === 'the envelope' ? { ...fields, records: [log()] } : { records: [log(), log(fields)] }
  }

  test.each(places)('refuses a different serviceId or environment in %s', async (place) => {
    const { organizationId, serviceId, key } = await newSender()
    const wrong = [
      { serviceId: randomUUID() },
      { serviceId: null },
      { serviceId: [serviceId] },
      { environment: 'staging' },
      { environment: 5 },
      { serviceId, environment: 'staging' },
    ]
    for (const fields of wrong) {
      const response = await send(key, bodyWith(place, fields)).expect(403)
      expect(response.body).toEqual(errorBody('scope_mismatch'))
    }
    expect(await stored('application_logs', organizationId)).toEqual([])

    for (const id of [serviceId, serviceId.toUpperCase()]) {
      await send(key, bodyWith(place, { serviceId: id, environment: 'production' })).expect(202)
    }
  })

  test('is checked even when no record is good', async () => {
    const { key } = await newSender()
    const response = await send(key, { environment: 'staging', records: ['x'] }).expect(403)
    expect(response.body).toEqual(errorBody('scope_mismatch'))
  })

  test.each(places)('refuses organizationId in %s', async (place) => {
    const { organizationId, key } = await newSender()
    // Even its own, and before a wrong service.
    const response = await send(key, bodyWith(place, { organizationId, serviceId: 'wrong' })).expect(400)
    expect(response.body).toEqual(errorBody('organization_not_allowed'))
    expect(await stored('application_logs', organizationId)).toEqual([])
  })
})

describe('the body', () => {
  test.each([[[]], [{}], [{ records: 'x' }], [{ records: [] }], [{ records: ['x'], extra: 1 }]])(
    'answers 400 invalid_body for %j',
    async (body) => {
      const { key } = await newSender()
      const response = await send(key, body).expect(400)
      expect(response.body).toEqual(errorBody('invalid_body'))
    },
  )

  test('answers 400 invalid_body when it is missing', async () => {
    const { key } = await newSender()
    const response = await http.post(LOGS).set('Authorization', `Bearer ${key}`).expect(400)
    expect(response.body).toEqual(errorBody('invalid_body'))
  })

  test('answers 400 invalid_body for a form and stores nothing', async () => {
    const { organizationId, key } = await newSender()
    const fields = Object.entries(log()).map(([name, value]) => [`records[0][${name}]`, value])
    const form = new URLSearchParams(fields).toString()
    const response = await http.post(LOGS).set('Authorization', `Bearer ${key}`).type('form').send(form).expect(400)
    expect(response.body).toEqual(errorBody('invalid_body'))
    expect(response.text).toContain('application/json')
    expect(await stored('application_logs', organizationId)).toEqual([])
  })

  test('accepts 500 records and refuses 501', async () => {
    const { organizationId, key } = await newSender()
    const response = await send(key, { records: Array.from({ length: 501 }, () => log()) }).expect(400)
    expect(response.body).toEqual(errorBody('too_many_records'))
    expect(await stored('application_logs', organizationId)).toEqual([])

    await send(key, { records: Array.from({ length: 500 }, (_, index) => log({ message: `log ${index}` })) }).expect(202, { accepted: 500, duplicates: 0, rejected: [] })
    expect(await stored('application_logs', organizationId)).toHaveLength(500)
  })

  test('accepts almost 1 MB and refuses more', async () => {
    const { organizationId, key } = await newSender()
    const records = Array.from({ length: 70 }, (_, index) => log({ message: `${10 + index} ${'word '.repeat(2960)}` }))
    const json = JSON.stringify({ records })
    expect(json.length).toBeLessThan(MAX_BODY)
    const post = () =>
      http.post(LOGS).set('Authorization', `Bearer ${key}`).set('Content-Type', 'application/json')

    // Spaces after the JSON bring it to the exact size.
    await post().send(json.padEnd(MAX_BODY)).expect(202, { accepted: 70, duplicates: 0, rejected: [] })

    const tooLarge = json.padEnd(MAX_BODY + 1)
    const plain = await post().send(tooLarge).expect(413)
    expect(plain.body).toEqual(errorBody('body_too_large'))

    const zipped = gzipSync(tooLarge)
    expect(zipped.length).toBeLessThan(100_000)
    const expanded = await post()
      .set('Content-Encoding', 'gzip')
      // Sends the bytes as they are, instead of as JSON.
      .serialize((data: unknown) => data as string)
      .send(zipped)
      .expect(413)
    expect(expanded.body).toEqual(errorBody('body_too_large'))
    expect(await stored('application_logs', organizationId)).toHaveLength(70)
  })

  test('stores a record containing \\u0000 and a lone surrogate', async () => {
    const { organizationId, key } = await newSender()
    const text = 'before\u0000 \ud800 after'
    const record = log({ message: text, attributes: { 'exception.message': text } })
    await send(key, { records: [record] }).expect(202, { accepted: 1, duplicates: 0, rejected: [] })
    const kept = 'before  after'
    expect(await stored('application_logs', organizationId)).toMatchObject([
      { message: kept, attributes: { 'exception.message': kept } },
    ])
  })
})

test('planted secrets are nowhere', async () => {
  const output = captureOutput()
  const { organizationId, key } = await newSender()
  const responses: string[] = []

  // With IDs, because two texts can be the same once their secrets are gone.
  const texts = PLANTED.map(({ text }, index) =>
    log({ eventId: `${index}`, message: text, attributes: { 'exception.message': text, 'user.note': text } }),
  )
  // The card number without separators is also a well-formed span ID.
  const misplaced = PLANTED.flatMap(({ secret }) => [
    log({ traceId: secret }),
    log({ spanId: secret }),
    log({ [secret]: 'x' }),
  ])
  const logs = await send(key, { records: [...texts, ...misplaced] }).expect(202)
  responses.push(logs.text)

  // These can be recognized without their surroundings.
  const tokens = PLANTED.filter(({ text, secret }) => text === `using ${secret} now`)
  expect(tokens.length).toBeGreaterThan(0)
  const named = tokens.flatMap(({ secret }) => [metric({ name: secret }), metric({ unit: secret })])
  const metrics = await send(key, { records: [...named, metric()] }, METRICS).expect(202)
  responses.push(metrics.text)

  const now = new Date().toISOString()
  const deployments = [
    ...PLANTED.map(({ text }, index) => ({ timestamp: now, version: `v${index}`, description: text })),
    ...tokens.map(({ secret }) => ({ timestamp: now, version: secret })),
  ]
  const deployed = await send(key, { records: deployments }, '/v1/ingestion/deployments').expect(202)
  expect(deployed.body).toMatchObject({ accepted: PLANTED.length })
  responses.push(deployed.text)

  // Short enough that the parser's own message would repeat all of it.
  const broken = await http
    .post(LOGS)
    .set('Authorization', `Bearer ${key}`)
    .set('Content-Type', 'application/json')
    .send('{"a":planted-code}')
    .expect(400)
  expect(broken.body).toEqual(errorBody('invalid_body'))
  responses.push(broken.text)

  const wrongKey = createKey().key
  responses.push((await send(wrongKey, { records: texts }).expect(401)).text)

  const { rows: tables } = await admin.query<{ name: string }>(
    `select tablename as name from pg_tables where schemaname = 'public'`,
  )
  const contents: string[] = []
  for (const { name } of tables) {
    const { rows } = await admin.query<{ row: string }>(`select t::text as row from ${escapeIdentifier(name)} t`)
    contents.push(...rows.map(({ row }) => row))
  }

  const places = { database: contents.join('\n'), output: output.text(), responses: responses.join('\n') }
  const secrets = [
    ...PLANTED,
    { name: 'the secret part of the key', secret: key.slice(-43) },
    { name: 'the secret part of a wrong key', secret: wrongKey.slice(-43) },
  ]
  // Names only, so that a failure does not print the secrets either.
  const leaks = Object.entries(places).flatMap(([place, text]) =>
    secrets.filter(({ secret }) => text.includes(secret)).map(({ name }) => `${name} in ${place}`),
  )
  expect(leaks).toEqual([])

  // Nothing leaked, and not because nothing was stored.
  expect(logs.body).toMatchObject({ accepted: texts.length })
  expect(metrics.body).toMatchObject({ accepted: 1 })
  expect(await stored('application_logs', organizationId)).toHaveLength(PLANTED.length)
})
