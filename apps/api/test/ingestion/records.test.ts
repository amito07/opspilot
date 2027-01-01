import { describe, expect, test } from 'vitest'
import { parseLog, parseMetric } from '../../src/ingestion/records.js'

const NOW = new Date('2026-12-29T12:00:00.000Z')

const LOG = { timestamp: '2026-12-29T11:59:00Z', severity: 'error', message: 'payment failed' }
const METRIC = { timestamp: '2026-12-29T11:59:00Z', name: 'http.requests', type: 'delta', value: 3 }

// Token-like values are built from pieces so that secret scanners ignore this file.
const KEY = 'opk_' + '0123456789abcdef'

// From parsed JSON, so that names such as `__proto__` are own properties, as in a real request.
const withField = (record: object, name: string) =>
  JSON.parse(`{"${name}":1,${JSON.stringify(record).slice(1)}`) as unknown

const manyAttributes = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`custom${i}`, i]))

// Objects, unlike arrays, can overflow the stack of `JSON.stringify` within the size limit.
function withNestedAttributes(record: object, level: string, depth: number) {
  const nested = level.repeat(depth) + '1' + '}'.repeat(depth)
  return JSON.parse(`${JSON.stringify(record).slice(0, -1)},"attributes":${nested}}`) as unknown
}

/** A log of exactly `bytes` bytes as JSON, mostly of characters that take two bytes each. */
function logOfSize(bytes: number) {
  const room = bytes - Buffer.byteLength(JSON.stringify({ ...LOG, message: '' }))
  return { ...LOG, message: 'é'.repeat(Math.floor(room / 2)) + 'a'.repeat(room % 2) }
}

test('normalizes a log', () => {
  expect(
    parseLog(
      {
        serviceId: 'svc_1',
        environment: 'production',
        timestamp: '2026-12-29T13:59:00.123456789+02:00',
        severity: 'Warning',
        message: 'retrying for jane.doe@example.com',
        traceId: '4BF92F3577B34DA6A3CE929D0E0E4736',
        spanId: '00F067AA0BA902B7',
        attributes: { 'http.route': '/payments/{id}', custom: 'dropped' },
      },
      NOW,
    ),
  ).toEqual({
    record: {
      recordKey: expect.any(Buffer) as Buffer,
      timestamp: new Date('2026-12-29T11:59:00.123Z'),
      severity: 'WARN',
      message: 'retrying for [redacted:email]',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      attributes: { 'http.route': '/payments/{id}' },
    },
  })
})

test('normalizes a metric', () => {
  expect(
    parseMetric(
      {
        serviceId: 'svc_1',
        environment: 'production',
        timestamp: '2026-12-29T06:29:00.5-05:30',
        name: 'http.server.duration',
        type: 'gauge',
        value: -12.5,
        unit: 'ms',
        attributes: { 'http.response.status_code': 200, custom: 'dropped' },
      },
      NOW,
    ),
  ).toEqual({
    record: {
      recordKey: expect.any(Buffer) as Buffer,
      timestamp: new Date('2026-12-29T11:59:00.500Z'),
      name: 'http.server.duration',
      type: 'gauge',
      value: -12.5,
      unit: 'ms',
      attributes: { 'http.response.status_code': 200 },
    },
  })
})

test.each([undefined, null])('takes %s as an optional field that was not given', (absent) => {
  expect(parseLog({ ...LOG, traceId: absent, spanId: absent, attributes: absent }, NOW)).toMatchObject({
    record: { traceId: null, spanId: null, attributes: {} },
  })
  expect(parseMetric({ ...METRIC, unit: absent, attributes: absent }, NOW)).toMatchObject({
    record: { unit: null, attributes: {} },
  })
})

// What applies to both kinds of record.
describe.each([
  { kind: 'log', parse: parseLog, valid: LOG },
  { kind: 'metric', parse: parseMetric, valid: METRIC },
])('a $kind', ({ parse, valid }) => {
  test.each([undefined, null, 'text', 7, true, [], [valid]])('cannot be %j', (input) => {
    expect(parse(input, NOW)).toEqual({ reason: 'invalid_record' })
  })

  test.each(['organizationId', 'extra', '__proto__', 'constructor', 'toString', 'toJSON'])(
    'cannot have the field %s',
    (name) => {
      expect(parse(withField(valid, name), NOW)).toEqual({ reason: 'unknown_field' })
    },
  )

  test('is checked for size before anything else', () => {
    const input = { ...valid, extra: 'é'.repeat(9000), timestamp: 'never' }
    expect(parse(input, NOW)).toEqual({ reason: 'record_too_large' })
  })

  test('does not throw on deeply nested input', () => {
    const nested = JSON.parse('['.repeat(100_000) + ']'.repeat(100_000)) as unknown
    expect(parse({ ...valid, attributes: nested }, NOW)).toEqual({ reason: 'record_too_large' })
  })

  // Whether such input can be measured depends on the size of the stack, so both outcomes are right.
  test.each([
    ['{"0":', 2000],
    ['{"toJSON":1,"a":', 900],
  ])('accepts or refuses %s nested %i deep, under the size limit', (level, depth) => {
    const result = parse(withNestedAttributes(valid, level, depth), NOW)
    expect(['accepted', 'record_too_large']).toContain('reason' in result ? result.reason : 'accepted')
  })

  test.each(['{"0":', '{"toJSON":1,"a":'])('refuses %s nested 100,000 deep', (level) => {
    expect(parse(withNestedAttributes(valid, level, 100_000), NOW)).toEqual({ reason: 'record_too_large' })
  })

  test.each([
    ['2026-12-28T12:00:00Z', 'exactly 24 hours old'],
    ['2026-12-29T12:05:00Z', 'exactly 5 minutes ahead'],
    ['2026-12-29t11:59:00z', 'in lower case'],
  ])('accepts the timestamp %s, %s', (timestamp) => {
    expect(parse({ ...valid, timestamp }, NOW)).toHaveProperty('record')
  })

  test.each([
    ['2026-12-28T11:59:59.999Z', 'timestamp_too_old'],
    ['2026-12-29T12:05:00.001Z', 'timestamp_in_future'],
    ['0099-01-01T00:00:00Z', 'timestamp_too_old'],
    [undefined, 'invalid_timestamp'],
    [1798545540000, 'invalid_timestamp'],
    ['yesterday', 'invalid_timestamp'],
    ['2026-12-29', 'invalid_timestamp'],
    ['2026-12-29T11:59:00', 'invalid_timestamp'],
    ['2026-12-29 11:59:00Z', 'invalid_timestamp'],
    ['2026-12-29T11:59:00+0200', 'invalid_timestamp'],
    ['2026-12-29T11:59:00+24:00', 'invalid_timestamp'],
    ['2026-12-29T11:59:00+01:60', 'invalid_timestamp'],
    ['2026-12-29T11:59:00.Z', 'invalid_timestamp'],
    ['2026-12-29T11:59:00.1234567890Z', 'invalid_timestamp'],
    ['2026-02-30T11:59:00Z', 'invalid_timestamp'],
    ['2026-13-01T11:59:00Z', 'invalid_timestamp'],
    ['2026-12-28T24:00:00Z', 'invalid_timestamp'],
    ['2026-12-29T25:00:00Z', 'invalid_timestamp'],
    ['2026-12-29T11:60:00Z', 'invalid_timestamp'],
    ['2026-12-29T11:59:60Z', 'invalid_timestamp'],
  ])('rejects the timestamp %s as %s', (timestamp, reason) => {
    expect(parse({ ...valid, timestamp }, NOW)).toEqual({ reason })
  })

  test.each([[[]], ['text'], [5]])('rejects the attributes %j', (attributes) => {
    expect(parse({ ...valid, attributes }, NOW)).toEqual({ reason: 'invalid_attributes' })
  })

  test('accepts 50 attributes and rejects 51, before filtering', () => {
    expect(parse({ ...valid, attributes: manyAttributes(50) }, NOW)).toHaveProperty('record')
    expect(parse({ ...valid, attributes: manyAttributes(51) }, NOW)).toEqual({
      reason: 'too_many_attributes',
    })
  })
})

test('accepts 16,384 bytes of JSON and rejects 16,385', () => {
  expect(Buffer.byteLength(JSON.stringify(logOfSize(16_384)))).toBe(16_384)
  expect(parseLog(logOfSize(16_384), NOW)).toHaveProperty('record')
  expect(parseLog(logOfSize(16_385), NOW)).toEqual({ reason: 'record_too_large' })
})

test.each([
  ['trace', 'TRACE'],
  ['debug', 'DEBUG'],
  ['info', 'INFO'],
  ['notice', 'INFO'],
  ['warn', 'WARN'],
  ['warning', 'WARN'],
  ['error', 'ERROR'],
  ['err', 'ERROR'],
  ['fatal', 'FATAL'],
  ['critical', 'FATAL'],
  ['alert', 'FATAL'],
  ['emergency', 'FATAL'],
])('reads the severity %s as %s, in any case', (alias, severity) => {
  for (const given of [alias, alias.toUpperCase()]) {
    expect(parseLog({ ...LOG, severity: given }, NOW)).toMatchObject({ record: { severity } })
  }
})

test.each([
  ['severity', undefined, 'invalid_severity'],
  ['severity', 3, 'invalid_severity'],
  ['severity', 'verbose', 'invalid_severity'],
  ['severity', ' info', 'invalid_severity'],
  ['severity', '__proto__', 'invalid_severity'],
  ['severity', 'constructor', 'invalid_severity'],
  ['severity', 'toString', 'invalid_severity'],
  ['message', undefined, 'invalid_message'],
  ['message', 42, 'invalid_message'],
  ['message', '', 'invalid_message'],
  ['message', ' \t\n ', 'invalid_message'],
  ['message', '\u200b\u0000\u00a0\u001b[31m', 'invalid_message'],
  ['traceId', '', 'invalid_trace_id'],
  ['traceId', 'a'.repeat(31), 'invalid_trace_id'],
  ['traceId', 'a'.repeat(33), 'invalid_trace_id'],
  ['traceId', 'g'.repeat(32), 'invalid_trace_id'],
  ['traceId', 5, 'invalid_trace_id'],
  ['traceId', `${'a'.repeat(16)}4111111111111111`, 'invalid_trace_id'],
  ['spanId', 'a'.repeat(15), 'invalid_span_id'],
  ['spanId', 'a'.repeat(17), 'invalid_span_id'],
  ['spanId', 'g'.repeat(16), 'invalid_span_id'],
  ['spanId', ['a'.repeat(16)], 'invalid_span_id'],
  ['spanId', '4111111111111111', 'invalid_span_id'],
])('rejects a log with %s %j as %s', (field, value, reason) => {
  expect(parseLog({ ...LOG, [field]: value }, NOW)).toEqual({ reason })
})

test.each([
  ['name', undefined, 'invalid_name'],
  ['name', '', 'invalid_name'],
  ['name', '1requests', 'invalid_name'],
  ['name', 'http requests', 'invalid_name'],
  ['name', 'a'.repeat(129), 'invalid_name'],
  ['name', ['requests'], 'invalid_name'],
  ['name', KEY, 'invalid_name'],
  ['type', undefined, 'unsupported_metric_type'],
  ['type', 'counter', 'unsupported_metric_type'],
  ['type', 'histogram', 'unsupported_metric_type'],
  ['type', 'Gauge', 'unsupported_metric_type'],
  ['value', undefined, 'invalid_value'],
  ['value', null, 'invalid_value'],
  ['value', '3', 'invalid_value'],
  ['value', NaN, 'invalid_value'],
  ['value', JSON.parse('1e999') as number, 'invalid_value'],
  ['value', JSON.parse('-1e999') as number, 'invalid_value'],
  ['unit', '', 'invalid_unit'],
  ['unit', 'a'.repeat(33), 'invalid_unit'],
  ['unit', 'requests per second', 'invalid_unit'],
  ['unit', 5, 'invalid_unit'],
  ['unit', KEY, 'invalid_unit'],
])('rejects a metric with %s %s as %s', (field, value, reason) => {
  expect(parseMetric({ ...METRIC, [field]: value }, NOW)).toEqual({ reason })
})

test('accepts the longest name and unit', () => {
  const input = { ...METRIC, name: 'a'.repeat(128), unit: '%{}/._^*-'.padEnd(32, '1') }
  expect(parseMetric(input, NOW)).toHaveProperty('record')
})

test('gives the reason for the first broken field', () => {
  const log = { ...LOG, attributes: [], severity: 'x', message: '' }
  expect(parseLog(log, NOW)).toEqual({ reason: 'invalid_attributes' })
  const metric = { ...METRIC, name: '', type: 'x', value: 'x', unit: '' }
  expect(parseMetric(metric, NOW)).toEqual({ reason: 'invalid_name' })
})

test('does not take the fields of one kind of record for the other', () => {
  expect(parseLog({ ...LOG, value: 1 }, NOW)).toEqual({ reason: 'unknown_field' })
  expect(parseMetric({ ...METRIC, message: 'x' }, NOW)).toEqual({ reason: 'unknown_field' })
})
