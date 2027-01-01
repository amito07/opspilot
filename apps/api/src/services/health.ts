import { NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import type { Capability } from '../credentials/capabilities.js'
import type { Database } from '../database/schema.js'
import type { Reason } from '../ingestion/records.js'

/** How often records were rejected for one reason, since the first time. */
export interface Rejection {
  source: Capability
  reason: Reason
  /** One of our own names, never what was sent. */
  field: string | null
  count: number
  firstSeenAt: Date
  lastSeenAt: Date
}

export interface EnvironmentHealth {
  id: string
  name: string
  activeCredentials: number
  /** When any of its credentials, including those that no longer work, last sent a batch. */
  lastContactAt: Date | null
  rejections: Rejection[]
}

/** How well a service is connected. Environments by name, and the latest rejection first. */
export async function readHealth(
  trx: Transaction<Database>,
  serviceId: string,
): Promise<{ environments: EnvironmentHealth[] }> {
  const service = await trx.selectFrom('services').select('id').where('id', '=', serviceId).executeTakeFirst()
  if (!service) throw new NotFoundException()
  const environments = await trx
    .selectFrom('service_environments as e')
    .leftJoin('integration_credentials as c', 'c.environment_id', 'e.id')
    .leftJoin('ingestion_usage as u', 'u.credential_id', 'c.id')
    .select(['e.id', 'e.name'])
    .select(
      sql<number>`(count(c.id) filter (where c.revoked_at is null and (c.expires_at is null or c.expires_at > now())))::int`.as(
        'activeCredentials',
      ),
    )
    .select((select) => select.fn.max('u.last_used_at').as('lastContactAt'))
    .where('e.service_id', '=', service.id)
    .groupBy(['e.id', 'e.name'])
    .orderBy('e.name')
    .execute()
  const rejections = await trx
    .selectFrom('ingestion_rejections')
    .select(['environment_id', 'source', 'reason', 'field', 'first_seen_at', 'last_seen_at'])
    // As a double, because the driver returns a bigint as text.
    .select(sql<number>`count::float8`.as('count'))
    .where('service_id', '=', service.id)
    .orderBy('last_seen_at', 'desc')
    .orderBy('reason')
    .execute()
  const byEnvironment = Map.groupBy(rejections, (row) => row.environment_id)
  return {
    environments: environments.map((environment) => ({
      ...environment,
      rejections: (byEnvironment.get(environment.id) ?? []).map((row) => ({
        // `recordRejections` writes nothing else.
        source: row.source as Capability,
        reason: row.reason as Reason,
        field: row.field,
        count: row.count,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
      })),
    })),
  }
}
