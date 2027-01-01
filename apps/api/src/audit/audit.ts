import type { Transaction } from 'kysely'
import type { Database } from '../database/schema.js'

/** Who makes a change. The worker, which writes its own entries, is the third kind in the table: `system`. */
export type Actor = { type: 'user'; id: string } | { type: 'operator' }

/** The operator command. */
export const OPERATOR: Actor = { type: 'operator' }

export type AuditAction =
  | 'organization.created'
  | 'organization.renamed'
  | 'member.role_changed'
  | 'member.removed'
  | 'invite.created'
  | 'invite.accepted'
  | 'invite.cancelled'
  | 'password_reset.created'
  | 'password_reset.used'
  | 'service.created'
  | 'service.renamed'
  | 'service.attributes_changed'
  | 'service.dependencies_changed'
  | 'environment.created'
  | 'credential.created'
  | 'credential.revoked'
  | 'incident.created'
  | 'incident.updated'
  | 'incident.status_changed'
  | 'incident.commented'
  | 'investigation.started'
  | 'investigation.finished'
  | 'investigation.cancelled'
  | 'hypothesis.reviewed'

/**
 * Adds an entry to the audit log. Call it in the transaction of the change, and only if something changed.
 * `details` must never hold a title, comment, note, key or token, and an email only for members, invites and resets.
 */
export async function recordAudit(
  trx: Transaction<Database>,
  entry: {
    organizationId: string
    actor: Actor
    action: AuditAction
    targetId: string
    incidentId?: string
    details?: Record<string, unknown>
  },
): Promise<void> {
  const { organizationId, actor, action, targetId, incidentId, details = {} } = entry
  await trx
    .insertInto('audit_events')
    .values({
      organization_id: organizationId,
      actor_type: actor.type,
      actor_id: actor.type === 'user' ? actor.id : null,
      action,
      target_id: targetId,
      incident_id: incidentId ?? null,
      details: JSON.stringify(details),
    })
    .execute()
}
