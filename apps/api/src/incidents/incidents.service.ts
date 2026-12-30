import { Injectable, NotFoundException } from '@nestjs/common'
import type { Transaction } from 'kysely'
import { recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { invalidField } from '../http/input.js'
import { type Page, toPage } from '../http/page.js'
import { addComment, type Comment } from './comments.js'
import {
  checkWindow,
  insertIncident,
  lockIncident,
  MAX_TITLE,
  scrubVisible,
  type Severity,
  type Status,
  TRANSITIONS,
} from './incidents.js'
import { type Investigation, listInvestigations } from './investigations.service.js'
import { readTimeline } from './timeline.js'

// How many of them an incident shows.
const MAX_INVESTIGATIONS = 20

export interface Incident {
  id: string
  number: number
  title: string
  severity: string
  status: string
  service: { id: string; name: string }
  environment: { id: string; name: string }
  from: Date
  to: Date
  createdAt: Date
}

@Injectable()
export class IncidentsService {
  constructor(private readonly tenants: TenantDatabase) {}

  /** The newest first. */
  list(
    organizationId: string,
    filter: { status?: Status; serviceId?: string },
    { limit, cursor }: Page,
  ): Promise<{ incidents: Incident[]; nextCursor: string | null }> {
    const { status, serviceId } = filter
    return this.tenants.run(organizationId, async (trx) => {
      const rows = await selectIncidents(trx)
        .$if(status !== undefined, (select) => select.where('i.status', '=', status!))
        .$if(serviceId !== undefined, (select) => select.where('i.service_id', '=', serviceId!))
        .$if(cursor !== null, (select) => select.where('i.id', '<', cursor!))
        .orderBy('i.id', 'desc')
        .limit(limit + 1)
        .execute()
      const { items, nextCursor } = toPage(rows, limit)
      return { incidents: items.map(toIncident), nextCursor }
    })
  }

  /** With its newest investigations. */
  find(organizationId: string, incidentId: string): Promise<Incident & { investigations: Investigation[] }> {
    return this.tenants.run(organizationId, async (trx) => {
      const incident = await readIncident(trx, incidentId)
      return { ...incident, investigations: await listInvestigations(trx, incident.id, MAX_INVESTIGATIONS) }
    })
  }

  async create(
    organizationId: string,
    callerId: string,
    input: { environmentId: string; title: string; severity: Severity; from: Date; to: Date },
  ): Promise<Incident> {
    const title = cleanVisibleTitle(input.title)
    checkWindow(input.from, input.to)
    return this.tenants.run(organizationId, async (trx) => {
      const actor = { type: 'user', id: callerId } as const
      const id = await insertIncident(trx, { organizationId, actor, ...input, title })
      // In the same transaction. If this fails, the incident must not exist, or a retry would make a second one.
      return readIncident(trx, id)
    })
  }

  /** Changes everything that is given, or nothing. */
  async change(
    organizationId: string,
    callerId: string,
    incidentId: string,
    input: { title?: string; severity?: Severity; status?: Status },
  ): Promise<Incident> {
    const { severity } = input
    const title = input.title === undefined ? undefined : cleanVisibleTitle(input.title)
    return this.tenants.run(organizationId, async (trx) => {
      const incident = await lockIncident(trx, incidentId)
      if (!incident) throw new NotFoundException()
      // Like the title and the severity below, the status that it already has is no change.
      const status = input.status === incident.status ? undefined : input.status
      // Checked first, because reopening a closed incident allows other changes with it.
      if (status !== undefined && !TRANSITIONS[incident.status].includes(status)) {
        throw new ApiError(409, 'invalid_transition', 'The incident cannot change from its current status to that one')
      }
      const newTitle = title === incident.title ? undefined : title
      const newSeverity = severity === incident.severity ? undefined : severity
      const fields = [...(newTitle === undefined ? [] : ['title']), ...(newSeverity === undefined ? [] : ['severity'])]
      // Without a status, equal values are refused too. With the status `closed`, they are a repeated request.
      if (incident.status === 'closed' && status === undefined && (input.status === undefined || fields.length > 0)) {
        throw new ApiError(409, 'incident_closed', 'The incident is closed. Reopen it to change it')
      }

      if (fields.length > 0 || status !== undefined) {
        await trx
          .updateTable('incidents')
          // Kysely leaves out what is undefined.
          .set({ title: newTitle, severity: newSeverity, status })
          .where('id', '=', incident.id)
          .execute()
      }
      const entry = {
        organizationId,
        actor: { type: 'user', id: callerId } as const,
        targetId: incident.id,
        incidentId: incident.id,
      }
      if (fields.length > 0) {
        // Only that the title changed, never its text.
        const change = newSeverity === undefined ? {} : { severity: { from: incident.severity, to: newSeverity } }
        await recordAudit(trx, { ...entry, action: 'incident.updated', details: { fields, ...change } })
      }
      if (status !== undefined) {
        const details = { from: incident.status, to: status }
        await recordAudit(trx, { ...entry, action: 'incident.status_changed', details })
      }
      return readIncident(trx, incident.id)
    })
  }

  comment(organizationId: string, callerId: string, incidentId: string, body: string): Promise<Comment> {
    return addComment(this.tenants, { organizationId, authorId: callerId, incidentId, body })
  }

  timeline(organizationId: string, incidentId: string, page: Page) {
    return readTimeline(this.tenants, { organizationId, incidentId, page })
  }
}

function cleanVisibleTitle(text: string): string {
  const title = scrubVisible(text, MAX_TITLE)
  if (title === null) throw invalidField('title', `must have 1 to ${MAX_TITLE} characters once secrets are removed`)
  return title
}

function selectIncidents(trx: Transaction<Database>) {
  return trx
    .selectFrom('incidents as i')
    .innerJoin('services as s', 's.id', 'i.service_id')
    .innerJoin('service_environments as e', 'e.id', 'i.environment_id')
    .select([
      'i.id',
      'i.number',
      'i.title',
      'i.severity',
      'i.status',
      's.id as serviceId',
      's.name as serviceName',
      'e.id as environmentId',
      'e.name as environmentName',
      'i.window_start as from',
      'i.window_end as to',
      'i.created_at as createdAt',
    ])
}

type Row = Awaited<ReturnType<ReturnType<typeof selectIncidents>['execute']>>[number]

function toIncident({ serviceId, serviceName, environmentId, environmentName, ...rest }: Row): Incident {
  return {
    ...rest,
    service: { id: serviceId, name: serviceName },
    environment: { id: environmentId, name: environmentName },
  }
}

async function readIncident(trx: Transaction<Database>, id: string): Promise<Incident> {
  const row = await selectIncidents(trx).where('i.id', '=', id).executeTakeFirst()
  if (!row) throw new NotFoundException()
  return toIncident(row)
}
