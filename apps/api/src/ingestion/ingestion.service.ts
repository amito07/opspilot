import { randomUUIDv7 } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Inject, Injectable } from '@nestjs/common'
import type { InsertResult, Transaction } from 'kysely'
import type { Capability } from '../credentials/capabilities.js'
import type { CredentialScope } from '../credentials/credential.guard.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { useQuota } from './quota.js'
import { recordKey } from './record-key.js'
import { type Keyed, type MetricRecord, type Parsed, parseDeployment, parseLog, parseMetric, type Reason } from './records.js'
import { recordRejections } from './rejections.js'
import { admitSeries } from './series.js'

export interface IngestionResult {
  /** How many records are new. */
  accepted: number
  /** How many valid records were stored before, or are more than once in the batch. */
  duplicates: number
  rejected: { index: number; reason: Reason }[]
}

/** What a credential is for. */
export interface Connection {
  service: { id: string; name: string }
  environment: { id: string; name: string }
  capabilities: string[]
}

export const RECORDS_PER_MINUTE = Symbol('RECORDS_PER_MINUTE')

type Stored<T> = Keyed<T> & { id: string }

const MAX_RECORDS = 500
// `organizationId` is known only so that it gets an answer of its own.
const ENVELOPE_FIELDS = new Set(['records', 'serviceId', 'environment', 'organizationId'])

@Injectable()
export class IngestionService {
  constructor(
    private readonly tenants: TenantDatabase,
    @Inject(RECORDS_PER_MINUTE) private readonly recordsPerMinute: number,
  ) {}

  /** Counts as a use of the credential, but takes nothing of its limit. */
  testConnection(scope: CredentialScope): Promise<Connection> {
    return this.tenants.run(scope.organizationId, async (trx) => {
      await useQuota(trx, scope, 0, this.recordsPerMinute)
      const { service, environment } = await trx
        .selectFrom('service_environments as e')
        .innerJoin('services as s', 's.id', 'e.service_id')
        .select(['s.name as service', 'e.name as environment'])
        .where('e.id', '=', scope.environmentId)
        .executeTakeFirstOrThrow()
      return {
        service: { id: scope.serviceId, name: service },
        environment: { id: scope.environmentId, name: environment },
        capabilities: scope.capabilities,
      }
    })
  }

  storeLogs(scope: CredentialScope, body: unknown): Promise<IngestionResult> {
    return this.store('logs', scope, body, parseLog, (trx, records) => {
      const rows = records.map(({ recordKey, traceId, spanId, attributes, ...same }) => ({
        ...scopeColumns(scope),
        ...same,
        record_key: recordKey,
        trace_id: traceId,
        span_id: spanId,
        attributes: JSON.stringify(attributes),
      }))
      // Without naming a constraint, because that would need the right to read the table.
      return trx.insertInto('application_logs').values(rows).onConflict((any) => any.doNothing()).executeTakeFirst()
    })
  }

  storeMetrics(scope: CredentialScope, body: unknown): Promise<IngestionResult> {
    const seriesOf = ({ name, type, unit, attributes }: MetricRecord) => recordKey(null, { name, type, unit, attributes })
    return this.store('metrics', scope, body, parseMetric, (trx, records) => {
      const rows = records.map(({ recordKey, attributes, ...same }) => ({
        ...scopeColumns(scope),
        ...same,
        record_key: recordKey,
        attributes: JSON.stringify(attributes),
      }))
      return trx.insertInto('metric_samples').values(rows).onConflict((any) => any.doNothing()).executeTakeFirst()
    }, seriesOf)
  }

  storeDeployments(scope: CredentialScope, body: unknown): Promise<IngestionResult> {
    return this.store('deployments', scope, body, parseDeployment, (trx, records) => {
      const rows = records.map(({ recordKey, ...same }) => ({ ...scopeColumns(scope), ...same, record_key: recordKey }))
      return trx.insertInto('deployment_events').values(rows).onConflict((any) => any.doNothing()).executeTakeFirst()
    })
  }

  /** With `seriesOf`, only the records whose series still fits into today's limit are stored. */
  private async store<T extends { timestamp: Date }>(
    source: Capability,
    scope: CredentialScope,
    body: unknown,
    parse: (input: unknown, now: Date, extraNames: readonly string[]) => Parsed<T>,
    insert: (trx: Transaction<Database>, records: Stored<T>[]) => Promise<InsertResult>,
    seriesOf?: (record: T) => Buffer,
  ): Promise<IngestionResult> {
    const { records, environments } = readEnvelope(body, scope)
    // Before the records are read, because that takes the most work. And in a transaction of its own, so that the
    // other batches of the credential need not wait until this one is stored.
    const extraNames = await this.tenants.run(scope.organizationId, async (trx) => {
      await useQuota(trx, scope, records.length, this.recordsPerMinute)
      const service = trx.selectFrom('services').select('attributes').where('id', '=', scope.serviceId)
      return (await service.executeTakeFirstOrThrow()).attributes
    })

    const now = new Date()
    let good: { index: number; record: Keyed<T> }[] = []
    const rejected: IngestionResult['rejected'] = []
    for (const [index, input] of records.entries()) {
      // Reading a large batch takes long, so other requests get a turn between two records.
      if (index > 0) await nextTurn()
      const parsed = parse(input, now, extraNames)
      if ('record' in parsed) good.push({ index, record: parsed.record })
      else rejected.push({ index, reason: parsed.reason })
    }

    let accepted = 0
    await this.tenants.run(scope.organizationId, async (trx) => {
      if (environments.length > 0) await checkEnvironments(trx, scope, environments)
      if (seriesOf && good.length > 0) {
        const withSeries = good.map((each) => ({ ...each, series: seriesOf(each.record) }))
        const admitted = await admitSeries(trx, scope, withSeries.map(({ series }) => series))
        const isAdmitted = ({ series }: { series: Buffer }) => admitted.has(series.toString('hex'))
        good = withSeries.filter(isAdmitted)
        const refused = withSeries.filter((each) => !isAdmitted(each))
        rejected.push(...refused.map(({ index }) => ({ index, reason: 'too_many_series' as const })))
        rejected.sort((a, b) => a.index - b.index)
      }
      if (good.length > 0) {
        const rows = readyToInsert(good.map(({ record }) => record))
        accepted = Number((await insert(trx, rows)).numInsertedOrUpdatedRows)
      }
      await recordRejections(trx, scope, source, rejected.map(({ reason }) => reason))
    })
    return { accepted, duplicates: good.length - accepted, rejected }
  }
}

/**
 * Two batches with the same records must insert them in the same order. Otherwise each could wait for a record of the
 * other, and Postgres would end one of them. The IDs keep the order in which the records were sent, which tells the
 * lines of a stack trace apart from each other when all have the same time.
 */
function readyToInsert<T extends { timestamp: Date }>(records: Keyed<T>[]): Stored<T>[] {
  const ids = records.map(() => randomUUIDv7()).sort()
  return records
    .map((record, index) => ({ ...record, id: ids[index]! }))
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.recordKey.compare(b.recordKey))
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
