import { NotFoundException } from '@nestjs/common'
import { recordAudit } from '../audit/audit.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { invalidField } from '../http/input.js'
import { scrubVisible } from './incidents.js'

// The same limit as in 0011_incident_management.sql.
export const MAX_COMMENT = 4000

export interface Comment {
  id: string
  body: string
  createdAt: Date
}

/** Adds a comment, also to a closed incident: a review afterwards is normal. */
export async function addComment(
  tenants: TenantDatabase,
  input: { organizationId: string; authorId: string; incidentId: string; body: string },
): Promise<Comment> {
  const { organizationId, authorId } = input
  const body = scrubVisible(input.body, MAX_COMMENT)
  if (body === null) throw invalidField('body', `must have 1 to ${MAX_COMMENT} characters once secrets are removed`)

  return tenants.run(organizationId, async (trx) => {
    // The ID as the database writes it, because the given one can have capitals.
    const incident = await trx
      .selectFrom('incidents')
      .select('id')
      .where('id', '=', input.incidentId)
      .executeTakeFirst()
    if (!incident) throw new NotFoundException()
    const comment = await trx
      .insertInto('incident_comments')
      .values({ organization_id: organizationId, incident_id: incident.id, author_id: authorId, body })
      .returning(['id', 'body', 'created_at as createdAt'])
      .executeTakeFirstOrThrow()
    await recordAudit(trx, {
      organizationId,
      actor: { type: 'user', id: authorId },
      action: 'incident.commented',
      targetId: comment.id,
      incidentId: incident.id,
    })
    return comment
  })
}
