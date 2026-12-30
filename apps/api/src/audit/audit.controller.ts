import { Controller, Get, Query, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { readPage, toPage } from '../http/page.js'
import { findActors } from './actors.js'

@Controller('v1/audit-events')
export class AuditController {
  constructor(private readonly tenants: TenantDatabase) {}

  @Get()
  @Access('admin')
  async list(@Req() { session }: SessionRequest, @Query() query: Record<string, unknown>) {
    const { limit, cursor } = readPage(query)
    return this.tenants.run(session.organizationId!, async (trx) => {
      const rows = await trx
        .selectFrom('audit_events')
        .select(['id', 'actor_type', 'actor_id', 'action', 'target_id', 'incident_id', 'details', 'created_at'])
        .$if(cursor !== null, (select) => select.where('id', '<', cursor!))
        .orderBy('id', 'desc')
        .limit(limit + 1)
        .execute()
      const { items, nextCursor } = toPage(rows, limit)

      const actorIds = items.map((row) => row.actor_id).filter((id) => id !== null)
      const actors = await findActors(trx, [...new Set(actorIds)])
      const events = items.map((row) => {
        const { name = null, email = null } = (row.actor_id && actors.get(row.actor_id)) || {}
        return {
          id: row.id,
          action: row.action,
          createdAt: row.created_at,
          actor: { type: row.actor_type, id: row.actor_id, name, email },
          targetId: row.target_id,
          incidentId: row.incident_id,
          details: row.details,
        }
      })
      return { events, nextCursor }
    })
  }
}
