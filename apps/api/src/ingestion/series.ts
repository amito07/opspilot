import { sql, type Transaction } from 'kysely'
import type { CredentialScope } from '../credentials/credential.guard.js'
import type { Database } from '../database/schema.js'

/** How many different metric series an environment may send on one UTC day. */
export const MAX_SERIES = 1000

/**
 * Returns which of these series may be stored, as hexadecimal text: those that arrived before today, and as many new
 * ones as still fit, the first ones first.
 */
export async function admitSeries(
  trx: Transaction<Database>,
  scope: CredentialScope,
  keys: Buffer[],
): Promise<Set<string>> {
  const wanted = [...new Map(keys.map((key) => [key.toString('hex'), key])).values()]
  const admitted = new Set<string>()
  const addKnown = async () => {
    for (const { record_key } of await findToday(trx, scope, wanted)) admitted.add(record_key.toString('hex'))
  }
  const missing = () => wanted.filter((key) => !admitted.has(key.toString('hex')))

  await addKnown()
  if (missing().length === 0) return admitted // as almost always, and then nothing is locked

  // One batch at a time may add series, or two could take the same last place. Another one may just have done it.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`metric_series:${scope.environmentId}`}, 0))`.execute(trx)
  await addKnown()
  const { count } = await today(trx, scope)
    .select((fields) => fields.fn.countAll<string>().as('count'))
    .executeTakeFirstOrThrow()
  const added = missing().slice(0, Math.max(0, MAX_SERIES - Number(count)))
  if (added.length > 0) {
    await trx
      .insertInto('metric_series')
      .values(
        added.map((record_key) => ({
          organization_id: scope.organizationId,
          service_id: scope.serviceId,
          environment_id: scope.environmentId,
          timestamp: START_OF_DAY,
          record_key,
        })),
      )
      .execute()
  }
  for (const key of added) admitted.add(key.toString('hex'))
  return admitted
}

// The time at which the transaction began, so it is the same day in every query of it.
const START_OF_DAY = sql<Date>`date_trunc('day', now(), 'UTC')`

function today(trx: Transaction<Database>, scope: CredentialScope) {
  return trx
    .selectFrom('metric_series')
    .where('organization_id', '=', scope.organizationId)
    .where('service_id', '=', scope.serviceId)
    .where('environment_id', '=', scope.environmentId)
    .where('timestamp', '=', START_OF_DAY)
}

function findToday(trx: Transaction<Database>, scope: CredentialScope, keys: Buffer[]) {
  return today(trx, scope)
    .select('record_key')
    .where('record_key', '=', sql<Buffer>`any(${keys}::bytea[])`)
    .execute()
}
