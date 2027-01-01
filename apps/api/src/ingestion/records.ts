import { filterAttributes, type AttributeValue } from '../redaction/attributes.js'
import { scrub } from '../redaction/scrub.js'
import { recordKey } from './record-key.js'

export type Severity = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL'

/** Why a record was rejected. A code never contains input text, so it is safe to return and to count. */
export type Reason =
  | 'invalid_record'
  | 'unknown_field'
  | 'record_too_large'
  | 'invalid_event_id'
  | 'invalid_timestamp'
  | 'timestamp_too_old'
  | 'timestamp_in_future'
  | 'invalid_attributes'
  | 'too_many_attributes'
  | 'invalid_severity'
  | 'invalid_message'
  | 'invalid_trace_id'
  | 'invalid_span_id'
  | 'invalid_name'
  | 'unsupported_metric_type'
  | 'invalid_value'
  | 'invalid_unit'
  | 'invalid_version'
  | 'invalid_status'
  | 'invalid_description'
  | 'too_many_series'

export interface LogRecord {
  timestamp: Date
  severity: Severity
  message: string
  traceId: string | null
  spanId: string | null
  attributes: Record<string, AttributeValue>
}

export interface MetricRecord {
  timestamp: Date
  name: string
  type: 'gauge' | 'delta'
  value: number
  unit: string | null
  attributes: Record<string, AttributeValue>
}

const DEPLOYMENT_STATUSES = ['started', 'succeeded', 'failed', 'rolled_back'] as const

export interface DeploymentRecord {
  timestamp: Date
  version: string
  status: (typeof DEPLOYMENT_STATUSES)[number]
  description: string | null
}

/** A record with the key that recognizes it when it is sent again. */
export type Keyed<T> = T & { recordKey: Buffer }
export type Parsed<T> = { record: Keyed<T> } | { reason: Reason }

const MAX_BYTES = 16_384
const MAX_ATTRIBUTES = 50
const MAX_EVENT_ID = 200
const MAX_DESCRIPTION = 1000
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_AHEAD_MS = 5 * 60 * 1000

// `serviceId` and `environment` are checked by the caller.
const SHARED_FIELDS = ['serviceId', 'environment', 'eventId', 'timestamp']
const LOG_FIELDS = new Set([...SHARED_FIELDS, 'attributes', 'severity', 'message', 'traceId', 'spanId'])
const METRIC_FIELDS = new Set([...SHARED_FIELDS, 'attributes', 'name', 'type', 'value', 'unit'])
const DEPLOYMENT_FIELDS = new Set([...SHARED_FIELDS, 'version', 'status', 'description'])

// A Map, so that names such as `constructor` are not found.
const SEVERITIES = new Map<string, Severity>([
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
])

// The groups are the date and time, the fraction of a second and the offset.
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/i
const TRACE_ID = /^[0-9a-f]{32}$/i
const SPAN_ID = /^[0-9a-f]{16}$/i
const METRIC_NAME = /^[A-Za-z][A-Za-z0-9_./-]{0,127}$/
const VERSION = /^(?=.*\S).{1,200}$/s
const UNIT = /^[A-Za-z0-9%{}/._^*-]{1,32}$/

class Rejection extends Error {
  constructor(readonly reason: Reason) {
    super(reason)
  }
}

// `extraNames` are the attributes that an admin lets the service send.
// In each parser the order of the fields decides which reason a record with several faults gets.
export function parseLog(input: unknown, now: Date, extraNames?: readonly string[]): Parsed<LogRecord> {
  return parse(input, LOG_FIELDS, (fields) => ({
    timestamp: readTimestamp(fields.timestamp, now),
    attributes: readAttributes(fields.attributes, extraNames),
    severity: readSeverity(fields.severity),
    message: readMessage(fields.message),
    traceId: readId(fields.traceId, TRACE_ID, 'invalid_trace_id'),
    spanId: readId(fields.spanId, SPAN_ID, 'invalid_span_id'),
  }))
}

export function parseMetric(input: unknown, now: Date, extraNames?: readonly string[]): Parsed<MetricRecord> {
  return parse(input, METRIC_FIELDS, (fields) => ({
    timestamp: readTimestamp(fields.timestamp, now),
    attributes: readAttributes(fields.attributes, extraNames),
    name: readName(fields.name),
    type: readType(fields.type),
    value: readValue(fields.value),
    unit: readUnit(fields.unit),
  }))
}

export function parseDeployment(input: unknown, now: Date): Parsed<DeploymentRecord> {
  return parse(input, DEPLOYMENT_FIELDS, (fields) => ({
    timestamp: readTimestamp(fields.timestamp, now),
    version: readVersion(fields.version),
    status: readStatus(fields.status),
    description: readDescription(fields.description),
  }))
}

function parse<T extends object>(
  input: unknown,
  known: Set<string>,
  read: (fields: Record<string, unknown>) => T,
): Parsed<T> {
  try {
    if (!isObject(input)) throw new Rejection('invalid_record')
    // Before anything else, so that the later checks only handle small input.
    if (isTooLarge(input)) throw new Rejection('record_too_large')
    if (!Object.keys(input).every((name) => known.has(name))) throw new Rejection('unknown_field')
    const eventId = readEventId(input.eventId)
    const record = read(input)
    return { record: { ...record, recordKey: recordKey(eventId, record) } }
  } catch (error) {
    if (error instanceof Rejection) return { reason: error.reason }
    throw error
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTooLarge(input: object): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES
  } catch {
    // `JSON.stringify` overflows the stack on deeply nested objects, even some within the limit.
    return true
  }
}

function readEventId(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value === '' || value.length > MAX_EVENT_ID) throw new Rejection('invalid_event_id')
  return value
}

function readTimestamp(value: unknown, now: Date): Date {
  const time = typeof value === 'string' ? toMilliseconds(value) : null
  if (time === null) throw new Rejection('invalid_timestamp')
  if (time < now.getTime() - MAX_AGE_MS) throw new Rejection('timestamp_too_old')
  if (time > now.getTime() + MAX_AHEAD_MS) throw new Rejection('timestamp_in_future')
  return new Date(time)
}

/** The time that an RFC 3339 timestamp names, or null when it is not one. */
export function toMilliseconds(text: string): number | null {
  const match = TIMESTAMP.exec(text)
  if (!match) return null
  const [, dateTime = '', fraction = '', , sign, hours, minutes] = match
  const written = dateTime.toUpperCase()
  const asUtc = Date.parse(`${written}Z`)
  // `Date` moves impossible values such as 30 February to a later day instead of refusing them.
  if (Number.isNaN(asUtc) || !new Date(asUtc).toISOString().startsWith(written)) return null
  const offset = sign ? (Number(hours) * 60 + Number(minutes)) * 60_000 : 0
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, '0'))
  return asUtc + milliseconds + (sign === '-' ? offset : -offset)
}

function readAttributes(value: unknown, extraNames?: readonly string[]): Record<string, AttributeValue> {
  if (value === undefined || value === null) return {}
  if (!isObject(value)) throw new Rejection('invalid_attributes')
  if (Object.keys(value).length > MAX_ATTRIBUTES) throw new Rejection('too_many_attributes')
  return filterAttributes(value, extraNames)
}

function readSeverity(value: unknown): Severity {
  const severity = typeof value === 'string' ? SEVERITIES.get(value.toLowerCase()) : undefined
  if (!severity) throw new Rejection('invalid_severity')
  return severity
}

function readMessage(value: unknown): string {
  // Checked after scrubbing, which removes invisible characters.
  const message = typeof value === 'string' ? scrub(value) : ''
  if (message.trim() === '') throw new Rejection('invalid_message')
  return message
}

function readId(value: unknown, pattern: RegExp, reason: Reason): string | null {
  if (value === undefined || value === null) return null
  // A card number can be a well-formed span ID.
  if (!isPlainName(value, pattern)) throw new Rejection(reason)
  return value.toLowerCase()
}

function readName(value: unknown): string {
  if (!isPlainName(value, METRIC_NAME)) throw new Rejection('invalid_name')
  return value
}

function readType(value: unknown): 'gauge' | 'delta' {
  if (value !== 'gauge' && value !== 'delta') throw new Rejection('unsupported_metric_type')
  return value
}

function readValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Rejection('invalid_value')
  return value
}

function readUnit(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (!isPlainName(value, UNIT)) throw new Rejection('invalid_unit')
  return value
}

function readVersion(value: unknown): string {
  if (!isPlainName(value, VERSION)) throw new Rejection('invalid_version')
  return value
}

function readStatus(value: unknown): DeploymentRecord['status'] {
  if (value === undefined || value === null) return 'succeeded'
  const status = DEPLOYMENT_STATUSES.find((known) => known === value)
  if (!status) throw new Rejection('invalid_status')
  return status
}

function readDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > MAX_DESCRIPTION) throw new Rejection('invalid_description')
  return scrub(value)
}

// A redacted name or ID is useless, so one that holds a secret is refused instead.
function isPlainName(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value) && scrub(value) === value
}
