import { sql } from 'kysely'
import { type Actor, recordAudit } from '../audit/audit.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { scrub } from '../redaction/scrub.js'

export const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const
export type Severity = (typeof SEVERITIES)[number]

// The same limits as in 0005_investigations.sql.
const MAX_TITLE = 200
const MAX_WINDOW_MS = 6 * 60 * 60 * 1000

/** Returns the new incident's ID. */
export async function createIncident(
  tenants: TenantDatabase,
  input: {
    organizationId: string
    service: string
    environment: string
    title: string
    severity: Severity
    from: Date
    to: Date
    actor: Actor
  },
): Promise<string> {
  const { organizationId, service, environment, severity, from, to, actor } = input
  const title = readTitle(input.title)
  const length = to.getTime() - from.getTime()
  // Written so that it also refuses NaN, which an invalid date gives.
  if (!(length > 0 && length <= MAX_WINDOW_MS)) {
    throw new Error('The window must end after it starts and last at most 6 hours')
  }

  return tenants.run(organizationId, async (trx) => {
    const place = await trx
      .selectFrom('service_environments as e')
      .innerJoin('services as s', 's.id', 'e.service_id')
      .select(['e.id as environmentId', 's.id as serviceId'])
      // By the database's clock. The minute allows for the clock of the computer that `to` comes from.
      .select(sql<boolean>`${to}::timestamptz > now() + interval '1 minute'`.as('endsInFuture'))
      .where('s.name', '=', service)
      .where('e.name', '=', environment)
      .executeTakeFirst()
    if (!place) throw new Error('The organization has no service with that name and environment')
    // An investigation compares the window with an equally long period, so all of it must have passed.
    if (place.endsInFuture) {
      throw new Error(
        'The window must not end in the future. For an ongoing incident, use the current time as the end',
      )
    }

    const { id } = await trx
      .insertInto('incidents')
      .values({
        organization_id: organizationId,
        service_id: place.serviceId,
        environment_id: place.environmentId,
        title,
        severity,
        window_start: from,
        window_end: to,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await recordAudit(trx, {
      organizationId,
      actor,
      action: 'incident.created',
      targetId: id,
      incidentId: id,
      details: { severity },
    })
    return id
  })
}

/** Queues an investigation for the worker. Returns its ID. */
export async function startInvestigation(
  tenants: TenantDatabase,
  input: { organizationId: string; incidentId: string; actor: Actor },
): Promise<string> {
  const { organizationId, incidentId, actor } = input
  return tenants.run(organizationId, async (trx) => {
    // Locked, so that nobody closes the incident in the meantime.
    const incident = await trx
      .selectFrom('incidents')
      .select('status')
      .where('id', '=', incidentId)
      .forUpdate()
      .executeTakeFirst()
    if (!incident) throw new Error('No incident has that ID')
    if (incident.status === 'closed') throw new Error('The incident is closed')

    const { id } = await trx
      .insertInto('investigations')
      .values({ organization_id: organizationId, incident_id: incidentId })
      .returning('id')
      .executeTakeFirstOrThrow()
    await trx.insertInto('jobs').values({ organization_id: organizationId, investigation_id: id }).execute()
    await recordAudit(trx, { organizationId, actor, action: 'investigation.started', targetId: id, incidentId })
    if (incident.status !== 'investigating') {
      await trx.updateTable('incidents').set({ status: 'investigating' }).where('id', '=', incidentId).execute()
      await recordAudit(trx, {
        organizationId,
        actor,
        action: 'incident.status_changed',
        targetId: incidentId,
        incidentId,
        details: { from: incident.status, to: 'investigating' },
      })
    }
    return id
  })
}

function readTitle(text: string): string {
  // Trimmed again, because scrubbing can remove an invisible character that stood before a space.
  const title = scrub(text.trim()).trim()
  // Counts characters as Postgres does. `length` would count an emoji twice.
  const length = [...title].length
  if (length < 1 || length > MAX_TITLE) throw new Error(`The title must be 1 to ${MAX_TITLE} characters`)
  return title
}
