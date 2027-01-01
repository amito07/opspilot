import { NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import { type Actor, recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { VISIBLE } from '../http/input.js'
import { lockOrganization } from '../members/members.service.js'
import { scrubWritten } from '../redaction/scrub.js'

export const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const
export type Severity = (typeof SEVERITIES)[number]

export const STATUSES = ['open', 'investigating', 'resolved', 'closed'] as const
export type Status = (typeof STATUSES)[number]

/** The statuses that a member can set, by the current one. Starting an investigation follows a rule of its own. */
export const TRANSITIONS: Record<Status, Status[]> = {
  open: ['investigating', 'resolved'],
  investigating: ['resolved'],
  resolved: ['closed', 'open'],
  closed: ['open'],
}

// The same limits as in 0005_investigations.sql.
export const MAX_TITLE = 200
const MAX_WINDOW_MS = 6 * 60 * 60 * 1000

/** The ID of the environment with these names, for the operator command. */
export async function findPlace(
  trx: Transaction<Database>,
  { service, environment }: { service: string; environment: string },
): Promise<string> {
  const place = await trx
    .selectFrom('service_environments as e')
    .innerJoin('services as s', 's.id', 'e.service_id')
    .select('e.id')
    .where('s.name', '=', service)
    .where('e.name', '=', environment)
    .executeTakeFirst()
  if (!place) throw new Error('The organization has no service with that name and environment')
  return place.id
}

export interface NewIncident {
  organizationId: string
  actor: Actor
  environmentId: string
  title: string
  severity: Severity
  from: Date
  to: Date
}

/** Returns the new incident's ID. */
export async function createIncident(tenants: TenantDatabase, input: NewIncident): Promise<string> {
  const title = cleanTitle(input.title)
  checkWindow(input.from, input.to)
  return tenants.run(input.organizationId, (trx) => insertIncident(trx, { ...input, title }))
}

/** `createIncident` within a transaction. The title must be clean and the window checked. */
export async function insertIncident(trx: Transaction<Database>, input: NewIncident): Promise<string> {
  const { organizationId, actor, title, severity, from, to } = input
  const place = await trx
    .selectFrom('service_environments')
    .select(['id as environmentId', 'service_id as serviceId'])
    // By the database's clock. The minute allows for the clock of the computer that `to` comes from.
    .select(sql<boolean>`${to}::timestamptz > now() + interval '1 minute'`.as('endsInFuture'))
    .where('id', '=', input.environmentId)
    .executeTakeFirst()
  if (!place) throw new NotFoundException()
  // An investigation compares the window with an equally long period, so all of it must have passed.
  if (place.endsInFuture) {
    throw invalid(
      'to',
      'The window must not end in the future. For an ongoing incident, use the current time as the end',
    )
  }

  // Until this ends, nobody else in the organization can take the same number.
  await lockOrganization(trx, organizationId)
  const { highest } = await trx
    .selectFrom('incidents')
    .select((select) => select.fn.max('number').as('highest'))
    .executeTakeFirstOrThrow()
  const number = (highest ?? 0) + 1
  const { id } = await trx
    .insertInto('incidents')
    .values({
      organization_id: organizationId,
      number,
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
    details: { number, severity },
  })
  return id
}

/**
 * Reads an incident and keeps others from changing it until the transaction ends. Not the stronger `for update`,
 * because a new comment or investigation that only points to the incident need not wait.
 */
export async function lockIncident(trx: Transaction<Database>, incidentId: string) {
  const incident = await trx
    .selectFrom('incidents')
    .select(['id', 'title', 'severity', 'status'])
    .where('id', '=', incidentId)
    .forNoKeyUpdate()
    .executeTakeFirst()
  // The table allows no other status.
  return incident && { ...incident, status: incident.status as Status }
}

export interface NewInvestigation {
  organizationId: string
  actor: Actor
  incidentId: string
  /** Null for the operator command, where each start is a new one. */
  idempotencyKey: string | null
  followUp?: FollowUp | null
}

/** Looks at an incident again after an earlier investigation of it. */
export interface FollowUp {
  parentId: string
  /** What a person wants it to look at. */
  note: string | null
}

// The same limit as in 0021_investigation_agent.sql.
export const MAX_FOLLOW_UP_NOTE = 500

/** Queues an investigation for the worker. `isNew` is false if the key has started this one before. */
export async function startInvestigation(
  tenants: TenantDatabase,
  input: NewInvestigation,
): Promise<{ id: string; isNew: boolean }> {
  return tenants.run(input.organizationId, (trx) => insertInvestigation(trx, input))
}

/** `startInvestigation` within a transaction. */
export async function insertInvestigation(
  trx: Transaction<Database>,
  input: NewInvestigation,
): Promise<{ id: string; isNew: boolean }> {
  const { organizationId, actor, idempotencyKey } = input
  // As the database writes it, because the given one can have capitals.
  const parentId = input.followUp?.parentId.toLowerCase() ?? null
  const note = cleanFollowUpNote(input.followUp?.note ?? null)
  // Locked, so that nobody closes the incident in the meantime, and equal requests come one after the other.
  const incident = await lockIncident(trx, input.incidentId)
  // The operator command prints these messages. The API answers a missing incident with its own.
  if (!incident) throw new NotFoundException('No incident has that ID')
  const incidentId = incident.id

  // Before the status, so that a repeated request gets its answer even if the incident is closed by now.
  if (idempotencyKey !== null) {
    const earlier = await trx
      .selectFrom('investigations')
      .select(['id', 'incident_id', 'parent_investigation_id', 'note'])
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst()
    if (earlier) {
      const isSame =
        earlier.incident_id === incidentId && earlier.parent_investigation_id === parentId && earlier.note === note
      if (!isSame) throw keyReused()
      return { id: earlier.id, isNew: false }
    }
  }
  if (incident.status === 'closed') throw new ApiError(409, 'incident_closed', 'The incident is closed')
  if (parentId !== null) await checkParent(trx, incidentId, parentId)

  const created = await trx
    .insertInto('investigations')
    .values({
      organization_id: organizationId,
      incident_id: incidentId,
      idempotency_key: idempotencyKey,
      parent_investigation_id: parentId,
      note,
    })
    .onConflict((conflict) => conflict.columns(['organization_id', 'idempotency_key']).doNothing())
    .returning('id')
    .executeTakeFirst()
  // A request for this incident would have waited above, so another incident used the key at the same moment.
  if (!created) throw keyReused()
  const { id } = created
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
  return { id, isNew: true }
}

function keyReused(): ApiError {
  return new ApiError(409, 'idempotency_key_reused', 'The Idempotency-Key was used for another request. Send a new one')
}

function cleanFollowUpNote(text: string | null): string | null {
  if (text === null) return null
  const note = scrubVisible(text, MAX_FOLLOW_UP_NOTE)
  if (note !== null) return note
  throw invalid('note', `note must have 1 to ${MAX_FOLLOW_UP_NOTE} characters once secrets are removed`)
}

/** Only one with a result can be followed up. */
async function checkParent(trx: Transaction<Database>, incidentId: string, parentId: string): Promise<void> {
  const parent = await trx
    .selectFrom('investigations')
    .select('status')
    .where('id', '=', parentId)
    .where('incident_id', '=', incidentId)
    .executeTakeFirst()
  if (!parent) throw new NotFoundException()
  if (parent.status !== 'completed' && parent.status !== 'inconclusive') {
    throw new ApiError(409, 'parent_not_finished', 'The earlier investigation has no result to follow up on')
  }
}

/** The title as it is stored: scrubbed, and still of an allowed length. */
export function cleanTitle(text: string): string {
  const title = scrubWithin(text, MAX_TITLE)
  if (title === null) throw invalid('title', `The title must be 1 to ${MAX_TITLE} characters`)
  return title
}

export function checkWindow(from: Date, to: Date): void {
  const length = to.getTime() - from.getTime()
  // Written so that it also refuses NaN, which an invalid date gives.
  if (!(length > 0 && length <= MAX_WINDOW_MS)) {
    throw invalid('to', 'The window must end after it starts and last at most 6 hours')
  }
}

/** The scrubbed text, or null if that leaves nothing or more than `maxLength` characters. A label can be longer. */
export function scrubWithin(text: string, maxLength: number): string | null {
  // Trimmed again, because scrubbing can remove an invisible character that stood before a space.
  const scrubbed = scrubWritten(text.trim()).trim()
  // Counts characters as Postgres does. `length` would count an emoji twice.
  const length = [...scrubbed].length
  return length >= 1 && length <= maxLength ? scrubbed : null
}

/** `scrubWithin`, but also null if what is left cannot be seen. The operator command allows that. */
export function scrubVisible(text: string, maxLength: number): string | null {
  const scrubbed = scrubWithin(text, maxLength)
  return scrubbed !== null && VISIBLE.test(scrubbed) ? scrubbed : null
}

/** Like `invalidField`, but with the whole sentence, which the operator command prints as it is. */
function invalid(field: string, message: string): ApiError {
  return new ApiError(400, 'invalid_request', message, { field })
}
