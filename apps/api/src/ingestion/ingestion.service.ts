import { setImmediate as nextTurn } from 'node:timers/promises'
import { Injectable } from '@nestjs/common'
import type { Transaction } from 'kysely'
import type { CredentialScope } from '../credentials/credential.guard.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { type Parsed, parseLog, parseMetric, type Reason } from './records.js'

export interface IngestionResult {
  accepted: number
  rejected: { index: number; reason: Reason }[]
}

const MAX_RECORDS = 500
// `organizationId` is known only so that it gets an answer of its own.
const ENVELOPE_FIELDS = new Set(['records', 'serviceId', 'environment', 'organizationId'])

@Injectable()
export class IngestionService {
  constructor(private readonly tenants: TenantDatabase) {}

  storeLogs(scope: CredentialScope, body: unknown): Promise<IngestionResult> {
    return this.store(scope, body, parseLog, async (trx, records) => {
      const rows = records.map(({ traceId, spanId, attributes, ...same }) => ({
        ...scopeColumns(scope),
        ...same,
        trace_id: traceId,
        span_id: spanId,
        attributes: JSON.stringify(attributes),
      }))
      await trx.insertInto('application_logs').values(rows).execute()
    })
  }

  storeMetrics(scope: CredentialScope, body: unknown): Promise<IngestionResult> {
    return this.store(scope, body, parseMetric, async (trx, records) => {
      const rows = records.map(({ attributes, ...same }) => ({
        ...scopeColumns(scope),
        ...same,
        attributes: JSON.stringify(attributes),
      }))
      await trx.insertInto('metric_samples').values(rows).execute()
    })
  }

  private async store<T>(
    scope: CredentialScope,
    body: unknown,
    parse: (input: unknown, now: Date) => Parsed<T>,
    insert: (trx: Transaction<Database>, records: T[]) => Promise<void>,
  ): Promise<IngestionResult> {
    const { records, environments } = readEnvelope(body, scope)

    const now = new Date()
    const good: T[] = []
    const rejected: IngestionResult['rejected'] = []
    for (const [index, input] of records.entries()) {
      // Reading a large batch takes long, so other requests get a turn between two records.
      if (index > 0) await nextTurn()
      const parsed = parse(input, now)
      if ('record' in parsed) good.push(parsed.record)
      else rejected.push({ index, reason: parsed.reason })
    }

    if (good.length > 0 || environments.length > 0) {
      await this.tenants.run(scope.organizationId, async (trx) => {
        if (environments.length > 0) await checkEnvironments(trx, scope, environments)
        if (good.length > 0) await insert(trx, good)
      })
    }
    return { accepted: good.length, rejected }
  }
}

/** Checks everything about the request that needs no database, apart from the records themselves. */
function readEnvelope(body: unknown, scope: CredentialScope): { records: unknown[]; environments: unknown[] } {
  if (!isObject(body) || !Object.keys(body).every((name) => ENVELOPE_FIELDS.has(name))) throw invalidBody()
  const { records } = body
  if (!Array.isArray(records) || records.length === 0) throw invalidBody()
  if (records.length > MAX_RECORDS) {
    throw new ApiError(400, 'too_many_records', `A request can hold at most ${MAX_RECORDS} records`)
  }

  const places = [body, ...records.filter(isObject)]
  const declared = (name: string) => places.filter((place) => Object.hasOwn(place, name)).map((place) => place[name])

  if (declared('organizationId').length > 0) {
    throw new ApiError(400, 'organization_not_allowed', 'Leave out organizationId. The credential decides it')
  }
  const isOwnService = (id: unknown) => typeof id === 'string' && id.toLowerCase() === scope.serviceId
  if (!declared('serviceId').every(isOwnService)) throw scopeMismatch()
  return { records, environments: declared('environment') }
}

async function checkEnvironments(
  trx: Transaction<Database>,
  scope: CredentialScope,
  declared: unknown[],
): Promise<void> {
  const { name } = await trx
    .selectFrom('service_environments')
    .select('name')
    .where('id', '=', scope.environmentId)
    .executeTakeFirstOrThrow()
  if (!declared.every((environment) => environment === name)) throw scopeMismatch()
}

function scopeColumns(scope: CredentialScope) {
  return {
    organization_id: scope.organizationId,
    service_id: scope.serviceId,
    environment_id: scope.environmentId,
  }
}

function invalidBody(): ApiError {
  return new ApiError(
    400,
    'invalid_body',
    'The body must be an object with a non-empty "records" list, sent as application/json',
  )
}

function scopeMismatch(): ApiError {
  return new ApiError(403, 'scope_mismatch', 'serviceId or environment does not match the credential')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
