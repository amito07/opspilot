import { NotFoundException } from '@nestjs/common'
import { findActors } from '../audit/actors.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { type Page, toPage } from '../http/page.js'

export interface TimelineEntry {
  id: string
  action: string
  createdAt: Date
  /** Without the email, because every member may read this. */
  actor: { type: string; name: string | null }
  /** The incident, or the investigation, comment or hypothesis that the entry is about. */
  targetId: string
  details: Record<string, unknown>
  /** The text, only for a comment. */
  comment?: string
}

/** What happened to an incident, from the audit log. The newest first. */
export async function readTimeline(
  tenants: TenantDatabase,
  input: { organizationId: string; incidentId: string; page: Page },
): Promise<{ entries: TimelineEntry[]; nextCursor: string | null }> {
  const { organizationId, incidentId, page } = input
  const { limit, cursor } = page
  return tenants.run(organizationId, async (trx) => {
    const incident = await trx.selectFrom('incidents').select('id').where('id', '=', incidentId).executeTakeFirst()
    if (!incident) throw new NotFoundException()

    const rows = await trx
      .selectFrom('audit_events as a')
      .leftJoin('incident_comments as c', 'c.id', 'a.target_id')
      .select(['a.id', 'a.actor_type', 'a.actor_id', 'a.action', 'a.target_id', 'a.details', 'a.created_at', 'c.body'])
      .where('a.incident_id', '=', incident.id)
      .$if(cursor !== null, (select) => select.where('a.id', '<', cursor!))
      .orderBy('a.id', 'desc')
      .limit(limit + 1)
      .execute()
    const { items, nextCursor } = toPage(rows, limit)

    const actorIds = items.map((row) => row.actor_id).filter((id) => id !== null)
    const actors = await findActors(trx, [...new Set(actorIds)])
    const entries = items.map((row) => ({
      id: row.id,
      action: row.action,
      createdAt: row.created_at,
      actor: { type: row.actor_type, name: (row.actor_id && actors.get(row.actor_id)?.name) || null },
      targetId: row.target_id,
      details: row.details,
      ...(row.body === null ? {} : { comment: row.body }),
    }))
    return { entries, nextCursor }
  })
}
