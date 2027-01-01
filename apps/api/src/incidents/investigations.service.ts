import { Injectable, NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import { recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { type FollowUp, insertInvestigation } from './incidents.js'
import { readContent, readInvestigation, type TimelineEntry } from './report.js'
import { addReview, type Decision, type Review, readReviews } from './reviews.js'

export interface Investigation {
  id: string
  incidentId: string
  /** The one that this follows up on, and what a person asked it to look at. */
  parentInvestigationId: string | null
  note: string | null
  status: string
  errorCode: string | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

export interface Report {
  testOutput: boolean
  /** Null when no model was asked, and in reports from before Phase 11. */
  model: string | null
  summary: string
  window: { from: string; to: string }
  observations: { evidence: string; text: string }[]
  hypotheses: {
    id: string
    statement: string
    strength: string
    /** Labels of evidence. */
    supports: string[]
    contradicts: string[]
    /** The newest first. */
    reviews: Review[]
  }[]
  evidence: { id: string; label: string; source: string; summary: string; recordCount: number }[]
  nextSteps: string[]
  dataGaps: string[]
  /** What changed, by time. Empty in reports from before Phase 10. */
  timeline: TimelineEntry[]
}

/** What the newest run did so far. An investigation has several if it was tried again. */
export interface Steps {
  /** Null before the first step. */
  attempt: number | null
  steps: {
    position: number
    kind: string
    tool: string | null
    service: string | null
    status: string
    evidenceCount: number | null
    startedAt: Date
    finishedAt: Date
  }[]
}

@Injectable()
export class InvestigationsService {
  constructor(private readonly tenants: TenantDatabase) {}

  /** `isNew` is false if the key has started this investigation before. */
  start(
    organizationId: string,
    callerId: string,
    incidentId: string,
    idempotencyKey: string,
    followUp: FollowUp | null,
  ): Promise<{ investigation: Investigation; isNew: boolean }> {
    return this.tenants.run(organizationId, async (trx) => {
      const actor = { type: 'user', id: callerId } as const
      const { id, isNew } = await insertInvestigation(trx, {
        organizationId,
        actor,
        incidentId,
        idempotencyKey,
        followUp,
      })
      return { investigation: await findInvestigation(trx, id), isNew }
    })
  }

  find(organizationId: string, investigationId: string): Promise<Investigation> {
    return this.tenants.run(organizationId, (trx) => findInvestigation(trx, investigationId))
  }

  /** Takes effect at once. The worker notices it soon after, and can save nothing in between. */
  cancel(organizationId: string, callerId: string, investigationId: string): Promise<Investigation> {
    return this.tenants.run(organizationId, async (trx) => {
      const { rows } = await sql<{ earlier: string | null }>`
        select app.cancel_investigation(${investigationId}) as earlier`.execute(trx)
      const investigation = await findInvestigation(trx, investigationId)
      // Cancelling again changes nothing.
      if (rows[0]?.earlier === 'cancelled') return investigation
      if (investigation.status !== 'cancelled') {
        throw new ApiError(409, 'investigation_finished', 'The investigation has already finished')
      }
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'investigation.cancelled',
        targetId: investigationId,
        incidentId: investigation.incidentId,
      })
      return investigation
    })
  }

  /** Every text is as stored, so it can hold anything that a model or a log line can. */
  report(organizationId: string, investigationId: string): Promise<Report> {
    return this.tenants.run(organizationId, async (trx) => {
      const { status, report, hypotheses, evidence } = await readInvestigation(trx, investigationId)
      if (status !== 'completed' && status !== 'inconclusive') {
        throw new ApiError(409, 'no_report', 'The investigation has no report')
      }
      // Neither can happen unless the worker saved something wrong. The errors hold none of the content.
      if (!report) throw new Error('The investigation has no report')
      const { testOutput, model, summary, window, observations, nextSteps, dataGaps, timeline } = readContent(report)
      const reviews = await readReviews(trx, investigationId)
      // Field by field, so that nothing else in the stored content gets out.
      return {
        testOutput,
        model: model ?? null,
        summary,
        window: { from: window.from, to: window.to },
        observations: observations.map((item) => ({ evidence: item.evidence, text: item.text })),
        hypotheses: hypotheses.map((hypothesis) => ({ ...hypothesis, reviews: reviews.get(hypothesis.id) ?? [] })),
        evidence: evidence.map((item) => ({
          id: item.id,
          label: item.label,
          source: item.source,
          summary: item.summary,
          recordCount: item.recordCount,
        })),
        nextSteps,
        dataGaps,
        timeline: timeline.map(({ at, evidence, text }) => ({ at, evidence, text })),
      }
    })
  }

  steps(organizationId: string, investigationId: string): Promise<Steps> {
    return this.tenants.run(organizationId, async (trx) => {
      const { id } = await findInvestigation(trx, investigationId)
      const newest = await trx
        .selectFrom('investigation_steps')
        .select(['run_id', 'attempt'])
        .where('investigation_id', '=', id)
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst()
      if (!newest) return { attempt: null, steps: [] }
      const steps = await trx
        .selectFrom('investigation_steps')
        .select(['position', 'kind', 'tool', 'service', 'status', 'evidence_count as evidenceCount'])
        .select(['started_at as startedAt', 'finished_at as finishedAt'])
        .where('investigation_id', '=', id)
        .where('run_id', '=', newest.run_id)
        .orderBy('position')
        .execute()
      return { attempt: newest.attempt, steps }
    })
  }

  evidence(organizationId: string, investigationId: string, evidenceId: string) {
    return this.tenants.run(organizationId, async (trx) => {
      const evidence = await trx
        .selectFrom('investigation_evidence')
        .select(['id', 'label', 'source', 'summary', 'excerpt', 'query'])
        .select(['record_count as recordCount', 'source_ids as sourceIds'])
        .where('id', '=', evidenceId)
        .where('investigation_id', '=', investigationId)
        .executeTakeFirst()
      if (!evidence) throw new NotFoundException()
      return evidence
    })
  }

  review(
    organizationId: string,
    callerId: string,
    hypothesisId: string,
    input: { decision: Decision; note: string | null },
  ): Promise<Review> {
    return addReview(this.tenants, { organizationId, reviewerId: callerId, hypothesisId, ...input })
  }
}

/** The investigations of an incident. The newest first. */
export function listInvestigations(
  trx: Transaction<Database>,
  incidentId: string,
  limit: number,
): Promise<Investigation[]> {
  return selectInvestigations(trx).where('incident_id', '=', incidentId).orderBy('id', 'desc').limit(limit).execute()
}

async function findInvestigation(trx: Transaction<Database>, id: string): Promise<Investigation> {
  const investigation = await selectInvestigations(trx).where('id', '=', id).executeTakeFirst()
  if (!investigation) throw new NotFoundException()
  return investigation
}

function selectInvestigations(trx: Transaction<Database>) {
  return trx
    .selectFrom('investigations')
    .select([
      'id',
      'incident_id as incidentId',
      'parent_investigation_id as parentInvestigationId',
      'note',
      'status',
      'error_code as errorCode',
      'created_at as createdAt',
      'started_at as startedAt',
      'finished_at as finishedAt',
    ])
}
