import { NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../database/schema.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { removeInvisible } from '../redaction/invisible.js'

export interface LoadedInvestigation {
  title: string
  severity: string
  service: string
  environment: string
  from: Date
  to: Date
  status: string
  errorCode: string | null
  /** As stored. `formatReport` checks it. */
  report: { schemaVersion: number; content: unknown } | null
  hypotheses: Hypothesis[]
  evidence: Evidence[]
}

interface Hypothesis {
  id: string
  statement: string
  strength: string
  /** Labels of evidence. */
  supports: string[]
  contradicts: string[]
}

interface Evidence {
  label: string
  id: string
  source: string
  summary: string
  recordCount: number
  /** A few of the records. */
  sourceIds: string[]
}

/** What a report's content must have. The worker writes it. */
interface Content {
  testOutput: boolean
  /** The model that wrote the report. Null when none was asked, and missing in reports from before Phase 11. */
  model?: string | null
  summary: string
  window: { from: string; to: string }
  observations: { evidence: string; text: string }[]
  nextSteps: string[]
  dataGaps: string[]
  /** What changed, by time. Empty in reports from before Phase 10, which have version 1. */
  timeline: TimelineEntry[]
}

export interface TimelineEntry {
  /** When the change started, or when the deployment was. */
  at: string
  /** The label of the evidence. */
  evidence: string
  text: string
}

const UNFINISHED = new Map([
  ['queued', 'The investigation is waiting to start.'],
  ['running', 'The investigation is running.'],
  ['cancelled', 'The investigation was cancelled.'],
])

const FAILURES = new Map([
  // Only from before Phase 11.
  ['llm_not_configured', 'The investigation failed because no AI model is configured.'],
  [
    'llm_unavailable',
    'The investigation failed because the AI model could not be reached. Is Ollama running?',
  ],
  ['llm_model_missing', 'The investigation failed because the AI model is not downloaded in Ollama.'],
  ['llm_error', 'The investigation failed because the AI model reported an error.'],
  ['invalid_model_output', 'The investigation failed because the AI model gave an invalid answer.'],
  ['timeout', 'The investigation failed because it took too long.'],
  ['worker_lost', 'The investigation failed because the AI engine stopped during its last attempt.'],
  ['internal_error', 'The investigation failed because of an internal error.'],
])

function describeFailure(errorCode: string | null): string {
  return FAILURES.get(errorCode ?? '') ?? 'The investigation failed for an unknown reason.'
}

export async function loadInvestigation(
  tenants: TenantDatabase,
  { organizationId, investigationId }: { organizationId: string; investigationId: string },
): Promise<LoadedInvestigation> {
  return tenants.run(organizationId, (trx) => readInvestigation(trx, investigationId))
}

/** `loadInvestigation` within a transaction. */
export async function readInvestigation(
  trx: Transaction<Database>,
  investigationId: string,
): Promise<LoadedInvestigation> {
  // Read first. The worker saves a result together with its status, so a finished status means that the
  // rest is there too.
  const investigation = await trx
    .selectFrom('investigations as v')
    .innerJoin('incidents as i', 'i.id', 'v.incident_id')
    .innerJoin('services as s', 's.id', 'i.service_id')
    .innerJoin('service_environments as e', 'e.id', 'i.environment_id')
    .select([
      'i.title',
      'i.severity',
      's.name as service',
      'e.name as environment',
      'i.window_start as from',
      'i.window_end as to',
      'v.status',
      'v.error_code as errorCode',
    ])
    .where('v.id', '=', investigationId)
    .executeTakeFirst()
  // The operator command prints this message. The API answers with its own.
  if (!investigation) throw new NotFoundException('No investigation has that ID')

  const report = await trx
    .selectFrom('investigation_reports')
    .select(['schema_version as schemaVersion', 'content'])
    .where('investigation_id', '=', investigationId)
    .executeTakeFirst()
  const evidence = await trx
    .selectFrom('investigation_evidence')
    .select(['label', 'id', 'source', 'summary', 'record_count as recordCount', 'source_ids as sourceIds'])
    .where('investigation_id', '=', investigationId)
    // E2 before E10.
    .orderBy(sql`length(label)`)
    .orderBy('label')
    .execute()
  const hypotheses = await trx
    .selectFrom('investigation_hypotheses')
    .select(['id', 'statement', 'strength'])
    .where('investigation_id', '=', investigationId)
    .orderBy('position')
    .execute()
  const links = await trx
    .selectFrom('hypothesis_evidence')
    .select(['hypothesis_id', 'evidence_id', 'relation'])
    .where('investigation_id', '=', investigationId)
    .execute()

  const labels = (hypothesisId: string, relation: string) =>
    evidence
      .filter(({ id }) =>
        links.some(
          (link) =>
            link.hypothesis_id === hypothesisId && link.evidence_id === id && link.relation === relation,
        ),
      )
      .map(({ label }) => label)
  return {
    ...investigation,
    report: report ?? null,
    evidence,
    hypotheses: hypotheses.map(({ id, statement, strength }) => ({
      id,
      statement,
      strength,
      supports: labels(id, 'supports'),
      contradicts: labels(id, 'contradicts'),
    })),
  }
}

/**
 * The investigation as text for a terminal. Every value in it is untrusted, so each goes through `clean`, and
 * only the title starts a line. The others could pass for a heading there.
 */
export function formatReport(investigation: LoadedInvestigation): string {
  const { status, errorCode, report } = investigation
  const heading = formatHeading(investigation)
  if (status === 'failed') {
    return `${heading}\n\n${describeFailure(errorCode)}`
  }
  if (status === 'queued' && errorCode) {
    const failure = describeFailure(errorCode).replace('The investigation failed', 'The last attempt failed')
    return `${heading}\n\nThe investigation is waiting to start again. ${failure}`
  }
  const unfinished = UNFINISHED.get(status)
  if (unfinished) return `${heading}\n\n${unfinished}`
  if (!report) throw new Error('The investigation has no report')

  const content = readContent(report)
  const blocks = [
    heading,
    `  ${clean(content.summary)}`,
    ...formatHypotheses(investigation),
    ...(content.timeline.length > 0 ? [section('Timeline (UTC)', content.timeline.map(formatEntry))] : []),
    section('Evidence', investigation.evidence.map(formatEvidence)),
    `${section('Next steps', content.nextSteps.map(bullet))}\n${section('Data gaps', content.dataGaps.map(bullet))}`,
  ]
  if (content.model) {
    blocks.unshift(
      `Written by the AI model ${clean(content.model)}. Check it against the evidence before you act on it.`,
    )
  }
  if (content.testOutput) blocks.unshift('TEST OUTPUT: written by the fake model, not a real analysis')
  return blocks.join('\n\n')
}

function formatHeading({ title, severity, status, from, to, service, environment }: LoadedInvestigation): string {
  const [startDay, startTime] = dayAndTime(from)
  const [endDay, endTime] = dayAndTime(to)
  const end = endDay === startDay ? endTime : `${endDay} ${endTime}`
  return [
    `${column(clean(title))}${clean(severity)}   ${clean(status)}`,
    `Window ${startDay} ${startTime}-${end} UTC   ${clean(service)} / ${clean(environment)}`,
  ].join('\n')
}

function dayAndTime(date: Date): [day: string, time: string] {
  const text = date.toISOString()
  return [text.slice(0, 10), text.slice(11, 19).replace(/:00$/, '')]
}

function formatHypotheses({ status, hypotheses, evidence }: LoadedInvestigation): string[] {
  if (hypotheses.length === 0) return ['The evidence supports no hypothesis.']
  const cited = (labels: string[]) =>
    evidence
      .filter(({ label }) => labels.includes(label))
      .map(({ label, summary }) => `[${clean(label)}] ${clean(summary)}`)
      .join(`\n${' '.repeat(15)}`) || 'none found'
  const list = hypotheses.map(({ statement, strength, supports, contradicts }, index) =>
    [
      `${column(`Hypothesis ${index + 1}`)}Evidence: ${clean(strength).toUpperCase()}`,
      `  ${clean(statement)}`,
      `  Supports     ${cited(supports)}`,
      `  Contradicts  ${cited(contradicts)}`,
    ].join('\n'),
  )
  return status === 'inconclusive' ? ['The evidence does not clearly support a cause.', ...list] : list
}

function formatEntry({ at, evidence, text }: TimelineEntry): string {
  return `${dayAndTime(new Date(at)).join(' ').padEnd(19)}  [${clean(evidence)}] ${clean(text)}`
}

function formatEvidence({ label, id, source, recordCount, sourceIds }: Evidence): string {
  const count = `${recordCount} ${recordCount === 1 ? 'record' : 'records'}`
  const examples = sourceIds.length > 0 ? `, for example ${sourceIds.slice(0, 2).map(clean).join(', ')}` : ''
  return `[${clean(label)}] ${clean(source).padEnd(11)}  ${clean(id)}   ${count}${examples}`
}

function section(name: string, lines: string[]): string {
  return [name, ...(lines.length > 0 ? lines : ['none']).map((line) => `  ${line}`)].join('\n')
}

function bullet(text: string): string {
  return `- ${clean(text)}`
}

/** The left column of a line, never touching the next one. */
function column(text: string): string {
  return `${text.padEnd(26)}   `
}

/**
 * Keeps a value on its own line and in reading order. White space becomes one space, because a long run of
 * spaces would also push the rest of the value onto a new line of the terminal.
 */
function clean(text: string): string {
  return removeInvisible(text).replace(/\s+/g, ' ')
}

/** Refuses anything unexpected, so that a report can never lose its test label unnoticed. */
export function readContent({ schemaVersion, content }: { schemaVersion: number; content: unknown }): Content {
  if (schemaVersion !== 1 && schemaVersion !== 2) throw new Error('The report has an unknown schema version')
  const complete: unknown = schemaVersion === 1 && isObject(content) ? { ...content, timeline: [] } : content
  if (!isContent(complete)) throw new Error('The report does not have the expected content')
  return complete
}

function isContent(value: unknown): value is Content {
  return (
    isObject(value) &&
    typeof value.testOutput === 'boolean' &&
    (value.model === undefined || value.model === null || typeof value.model === 'string') &&
    typeof value.summary === 'string' &&
    isObject(value.window) &&
    typeof value.window.from === 'string' &&
    typeof value.window.to === 'string' &&
    Array.isArray(value.observations) &&
    value.observations.every(
      (item: unknown) => isObject(item) && typeof item.evidence === 'string' && typeof item.text === 'string',
    ) &&
    isTextList(value.nextSteps) &&
    isTextList(value.dataGaps) &&
    Array.isArray(value.timeline) &&
    value.timeline.every(isTimelineEntry)
  )
}

function isTimelineEntry(value: unknown): value is TimelineEntry {
  return (
    isObject(value) &&
    typeof value.at === 'string' &&
    !Number.isNaN(Date.parse(value.at)) &&
    typeof value.evidence === 'string' &&
    typeof value.text === 'string'
  )
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
