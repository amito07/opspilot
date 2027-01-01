import { sql, type Transaction } from 'kysely'
import type { CredentialScope } from '../credentials/credential.guard.js'
import type { Database } from '../database/schema.js'
import { ApiError } from '../http/api-error.js'

/**
 * Counts the records of a batch for its credential, and notes the use. Throws if they go over the limit, and then
 * counts nothing: a sender that keeps trying would otherwise never get through.
 */
export async function useQuota(
  trx: Transaction<Database>,
  { organizationId, credentialId }: CredentialScope,
  records: number,
  limit: number,
): Promise<void> {
  // One statement counts and decides, so that two batches cannot both take the last places. The stored minute can be
  // the next one, if another request was faster. One further ahead means that the clock was set back.
  const isCurrent = sql<boolean>`usage.window_start between excluded.window_start
    and excluded.window_start + interval '1 minute'`
  const counted = await sql`
    insert into ingestion_usage as usage (organization_id, credential_id, window_start, records, last_used_at)
    values (${organizationId}, ${credentialId}, date_trunc('minute', now()), ${records}, now())
    on conflict (organization_id, credential_id) do update set
      window_start = case when ${isCurrent} then usage.window_start else excluded.window_start end,
      records = case when ${isCurrent} then usage.records else 0 end + excluded.records,
      last_used_at = excluded.last_used_at
    where not ${isCurrent} or usage.records + excluded.records <= ${limit}`.execute(trx)
  if (counted.numAffectedRows) return

  const { seconds } = await trx
    .selectFrom('ingestion_usage')
    .select(
      sql<number>`greatest(1, ceil(extract(epoch from window_start + interval '1 minute' - now())))::integer`.as(
        'seconds',
      ),
    )
    .where('credential_id', '=', credentialId)
    .executeTakeFirstOrThrow()
  const message = 'This credential has reached its limit of records per minute'
  throw new ApiError(429, 'quota_exceeded', message, undefined, seconds)
}
