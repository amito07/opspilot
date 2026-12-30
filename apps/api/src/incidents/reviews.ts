import { NotFoundException } from '@nestjs/common'
import type { Transaction } from 'kysely'
import { findActors } from '../audit/actors.js'
import { recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { invalidField } from '../http/input.js'
import { scrubVisible } from './incidents.js'

export const DECISIONS = ['accepted', 'rejected', 'confirmed'] as const
export type Decision = (typeof DECISIONS)[number]

// The same limit as in 0012_investigation_access.sql.
export const MAX_NOTE = 2000

export interface Review {
  id: string
  decision: string
  note: string | null
  /** Without the email, because every member may read this. */
  reviewer: { name: string | null }
  createdAt: Date
}

/** Adds a review. An earlier one stays, and a closed incident takes one too: a review afterwards is normal. */
export async function addReview(
  tenants: TenantDatabase,
  input: {
    organizationId: string
    reviewerId: string
    hypothesisId: string
    decision: Decision
    note: string | null
  },
): Promise<Review> {
  const { organizationId, reviewerId, decision } = input
  const note = input.note === null ? null : cleanNote(input.note)

  return tenants.run(organizationId, async (trx) => {
    const hypothesis = await trx
      .selectFrom('investigation_hypotheses as h')
      .innerJoin('investigations as v', 'v.id', 'h.investigation_id')
      .select(['h.id', 'h.investigation_id as investigationId', 'v.incident_id as incidentId'])
      .where('h.id', '=', input.hypothesisId)
      .executeTakeFirst()
    if (!hypothesis) throw new NotFoundException()
    const { id: hypothesisId, investigationId, incidentId } = hypothesis
    const review = await trx
      .insertInto('hypothesis_reviews')
      .values({
        organization_id: organizationId,
        investigation_id: investigationId,
        hypothesis_id: hypothesisId,
        reviewer_id: reviewerId,
        decision,
        note,
      })
      .returning(['id', 'decision', 'note', 'created_at as createdAt'])
      .executeTakeFirstOrThrow()
    // Never the note.
    await recordAudit(trx, {
      organizationId,
      actor: { type: 'user', id: reviewerId },
      action: 'hypothesis.reviewed',
      targetId: hypothesisId,
      incidentId,
      details: { decision, investigationId },
    })
    // After the entry, because only people in the log are found.
    const actors = await findActors(trx, [reviewerId])
    return { ...review, reviewer: { name: actors.get(reviewerId)?.name ?? null } }
  })
}

/** The reviews of an investigation, by the ID of the hypothesis. The newest first. */
export async function readReviews(trx: Transaction<Database>, investigationId: string): Promise<Map<string, Review[]>> {
  const rows = await trx
    .selectFrom('hypothesis_reviews')
    .select(['id', 'hypothesis_id', 'reviewer_id', 'decision', 'note', 'created_at as createdAt'])
    .where('investigation_id', '=', investigationId)
    .orderBy('id', 'desc')
    .execute()
  const actors = await findActors(trx, [...new Set(rows.map((row) => row.reviewer_id))])
  const reviews = new Map<string, Review[]>()
  for (const { hypothesis_id: hypothesisId, reviewer_id: reviewerId, ...rest } of rows) {
    const review = { ...rest, reviewer: { name: actors.get(reviewerId)?.name ?? null } }
    const others = reviews.get(hypothesisId)
    if (others) others.push(review)
    else reviews.set(hypothesisId, [review])
  }
  return reviews
}

function cleanNote(text: string): string {
  const note = scrubVisible(text, MAX_NOTE)
  if (note === null) throw invalidField('note', `must have 1 to ${MAX_NOTE} characters once secrets are removed`)
  return note
}
