import { sql, type Transaction } from 'kysely'
import type { Capability } from '../credentials/capabilities.js'
import type { CredentialScope } from '../credentials/credential.guard.js'
import type { Database } from '../database/schema.js'
import type { Reason } from './records.js'

/** The field each reason is about. A fixed list, because the name of a field that was sent could be a secret. */
const FIELDS: Record<Reason, string | null> = {
  invalid_record: null,
  unknown_field: null,
  record_too_large: null,
  too_many_series: null,
  invalid_event_id: 'eventId',
  invalid_timestamp: 'timestamp',
  timestamp_too_old: 'timestamp',
  timestamp_in_future: 'timestamp',
  invalid_attributes: 'attributes',
  too_many_attributes: 'attributes',
  invalid_severity: 'severity',
  invalid_message: 'message',
  invalid_trace_id: 'traceId',
  invalid_span_id: 'spanId',
  invalid_name: 'name',
  unsupported_metric_type: 'type',
  invalid_value: 'value',
  invalid_unit: 'unit',
  invalid_version: 'version',
  invalid_status: 'status',
  invalid_description: 'description',
}

/**
 * Adds the rejected records of a batch to the counts of their environment. Call it last in the transaction, because
 * every other batch with the same reason waits until this one is stored.
 */
export async function recordRejections(
  trx: Transaction<Database>,
  scope: CredentialScope,
  source: Capability,
  reasons: Reason[],
): Promise<void> {
  if (reasons.length === 0) return
  const counts = new Map<Reason, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  // In a fixed order, so that two batches with the same reasons do not wait for each other.
  const rows = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([reason, count]) => ({
    organization_id: scope.organizationId,
    service_id: scope.serviceId,
    environment_id: scope.environmentId,
    source,
    reason,
    field: FIELDS[reason],
    count,
  }))
  await trx
    .insertInto('ingestion_rejections')
    .values(rows)
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'service_id', 'environment_id', 'source', 'reason']).doUpdateSet({
        count: sql`ingestion_rejections.count + excluded.count`,
        // Not `now()`, which is when the transaction began. Another batch can have begun later and ended earlier.
        last_seen_at: sql`clock_timestamp()`,
      }),
    )
    .execute()
}
