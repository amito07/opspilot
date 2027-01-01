import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { formatReport, type LoadedInvestigation, loadInvestigation } from '../../src/incidents/report.js'
import { createOrganization, type Organization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

const EVIDENCE_ID = '01900000-0000-7000-8000-000000000001'
const HYPOTHESIS_ID = '01900000-0000-7000-8000-000000000002'
const LOG_IDS = ['01900000-0000-7000-8000-00000000000a', '01900000-0000-7000-8000-00000000000b']

const content = {
  testOutput: true,
  summary: 'The connection pool ran out.',
  window: { from: '2026-12-29T10:00:00Z', to: '2026-12-29T10:30:00Z' },
  observations: [{ evidence: 'E1', text: 'not printed' }],
  nextSteps: ['Check the pool size'],
  dataGaps: ['Traces are not collected', 'SQL is not collected'],
}

const pool412 = {
  label: 'E1',
  id: EVIDENCE_ID,
  source: 'logs',
  summary: '412 x "unable to acquire connection after # ms", 0 before',
  recordCount: 412,
  sourceIds: [...LOG_IDS, randomUUID()],
}

const completed: LoadedInvestigation = {
  title: 'Payment API latency',
  severity: 'sev2',
  service: 'payment-service',
  environment: 'production',
  from: new Date('2026-12-29T10:00:00Z'),
  to: new Date('2026-12-29T10:30:00Z'),
  status: 'completed',
  errorCode: null,
  report: { schemaVersion: 1, content },
  hypotheses: [
    { id: HYPOTHESIS_ID, statement: 'The pool is too small.', strength: 'moderate', supports: ['E1'], contradicts: [] },
  ],
  evidence: [pool412],
}

function withContent(changes: Record<string, unknown>): LoadedInvestigation {
  return { ...completed, report: { schemaVersion: 1, content: { ...content, ...changes } } }
}

function withTimeline(timeline: unknown): LoadedInvestigation {
  return { ...completed, report: { schemaVersion: 2, content: { ...content, timeline } } }
}

describe('formatReport', () => {
  test('prints hypotheses with their evidence', () => {
    expect(formatReport(completed)).toBe(`TEST OUTPUT: written by the fake model, not a real analysis

Payment API latency          sev2   completed
Window 2026-12-29 10:00-10:30 UTC   payment-service / production

  The connection pool ran out.

Hypothesis 1                 Evidence: MODERATE
  The pool is too small.
  Supports     [E1] 412 x "unable to acquire connection after # ms", 0 before
  Contradicts  none found

Evidence
  [E1] logs         ${EVIDENCE_ID}   412 records, for example ${LOG_IDS[0]}, ${LOG_IDS[1]}

Next steps
  - Check the pool size
Data gaps
  - Traces are not collected
  - SQL is not collected`)
  })

  test('lines up several hypotheses and evidence items', () => {
    const metric = {
      label: 'E2',
      id: randomUUID(),
      source: 'metrics',
      summary: 'pool.waiting rose',
      recordCount: 1,
      sourceIds: [LOG_IDS[0]!],
    }
    const text = formatReport({
      ...completed,
      evidence: [pool412, metric],
      hypotheses: [
        { id: randomUUID(), statement: 'First.', strength: 'strong', supports: ['E1', 'E2'], contradicts: [] },
        { id: randomUUID(), statement: 'Second.', strength: 'weak', supports: ['E1'], contradicts: ['E2'] },
      ],
    })
    expect(text).toContain(`Hypothesis 1                 Evidence: STRONG
  First.
  Supports     [E1] ${pool412.summary}
               [E2] pool.waiting rose
  Contradicts  none found

Hypothesis 2                 Evidence: WEAK
  Second.
  Supports     [E1] ${pool412.summary}
  Contradicts  [E2] pool.waiting rose
`)
    expect(text).toContain(`  [E2] metrics      ${metric.id}   1 record, for example ${LOG_IDS[0]}`)
  })

  test('prints the timeline by time, each text on its own line', () => {
    const investigation = withTimeline([
      { at: '2026-12-29T09:55:00Z', evidence: 'E2', text: 'deployment of version "v2"' },
      { at: '2026-12-29T10:04:30.25Z', evidence: 'E1', text: 'timeouts\n\u001b[31mHypothesis 1' },
    ])
    expect(formatReport(investigation)).toContain(`

Timeline (UTC)
  2026-12-29 09:55     [E2] deployment of version "v2"
  2026-12-29 10:04:30  [E1] timeouts Hypothesis 1

Evidence
`)
  })

  test('has no timeline when nothing changed, and in reports of the first version', () => {
    expect(formatReport(withTimeline([]))).not.toContain('Timeline')
    expect(formatReport(completed)).not.toContain('Timeline')
  })

  test.each([
    ['none', undefined],
    ['no list', {}],
    ['an entry without evidence', [{ at: '2026-12-29T09:55:00Z', text: 'x' }]],
    ['an entry without text', [{ at: '2026-12-29T09:55:00Z', evidence: 'E1' }]],
    ['a time that is none', [{ at: 'soon', evidence: 'E1', text: 'x' }]],
    ['a time that is a number', [{ at: 1, evidence: 'E1', text: 'x' }]],
  ])('refuses a broken timeline: %s', (_name, timeline) => {
    expect(() => formatReport(withTimeline(timeline))).toThrow('The report does not have the expected content')
  })

  test('says that no cause is clear before the weak hypotheses of an inconclusive investigation', () => {
    const sentence = 'The evidence does not clearly support a cause.'
    const weak = { ...completed, status: 'inconclusive' }
    expect(formatReport(weak)).toContain(`\n\n${sentence}\n\nHypothesis 1 `)
    expect(formatReport(completed)).not.toContain(sentence)
    expect(formatReport({ ...weak, hypotheses: [] })).not.toContain(sentence)
  })

  test('has no test label on a real report', () => {
    expect(formatReport(withContent({ testOutput: false }))).toMatch(/^Payment API latency /)
  })

  test.each([
    ['qwen3.5:4b', 'qwen3.5:4b'],
    ['\u001b[2Jqwen\n\n3.5\u202e', 'qwen 3.5'],
  ])('starts with the model that wrote it (%j)', (model, printed) => {
    const [first] = formatReport(withContent({ testOutput: false, model })).split('\n\n')
    expect(first).toBe(
      `Written by the AI model ${printed}. Check it against the evidence before you act on it.`,
    )
  })

  test('names no model when none was asked', () => {
    expect(formatReport(withContent({ model: null }))).toBe(formatReport(completed))
  })

  test('names both days of a window that crosses midnight, and seconds when there are any', () => {
    const text = formatReport({
      ...completed,
      from: new Date('2026-12-29T23:00:15Z'),
      to: new Date('2026-12-30T01:00:00Z'),
    })
    expect(text).toContain('Window 2026-12-29 23:00:15-2026-12-30 01:00 UTC   ')
  })

  test('says when the evidence supports no hypothesis', () => {
    const text = formatReport({ ...completed, status: 'inconclusive', hypotheses: [], evidence: [] })
    expect(text).toContain('inconclusive')
    expect(text).toContain('\n\nThe evidence supports no hypothesis.\n\n')
    expect(text).toContain('Evidence\n  none\n')
    expect(text).not.toContain('Hypothesis')
  })

  test.each([
    ['queued', null, 'The investigation is waiting to start.'],
    [
      'queued',
      'llm_unavailable',
      'The investigation is waiting to start again. The last attempt failed because the AI model could not be reached. Is Ollama running?',
    ],
    ['queued', 'constructor', 'The investigation is waiting to start again. The last attempt failed for an unknown reason.'],
    ['running', null, 'The investigation is running.'],
    ['cancelled', null, 'The investigation was cancelled.'],
    ['failed', 'llm_not_configured', 'The investigation failed because no AI model is configured.'],
    [
      'failed',
      'llm_unavailable',
      'The investigation failed because the AI model could not be reached. Is Ollama running?',
    ],
    ['failed', 'llm_model_missing', 'The investigation failed because the AI model is not downloaded in Ollama.'],
    ['failed', 'llm_error', 'The investigation failed because the AI model reported an error.'],
    ['failed', 'invalid_model_output', 'The investigation failed because the AI model gave an invalid answer.'],
    ['failed', 'timeout', 'The investigation failed because it took too long.'],
    ['failed', 'internal_error', 'The investigation failed because of an internal error.'],
    ['failed', 'planted', 'The investigation failed for an unknown reason.'],
    ['failed', 'worker_lost', 'The investigation failed because the AI engine stopped during its last attempt.'],
    ['failed', 'constructor', 'The investigation failed for an unknown reason.'],
    ['failed', null, 'The investigation failed for an unknown reason.'],
  ])('prints a %s investigation (%s) without a report', (status, errorCode, sentence) => {
    const unfinished = { ...completed, status, errorCode, report: null, hypotheses: [], evidence: [] }
    expect(formatReport(unfinished)).toBe(`Payment API latency          sev2   ${status}
Window 2026-12-29 10:00-10:30 UTC   payment-service / production

${sentence}`)
  })

  test('refuses a report with an unknown schema version', () => {
    expect(() => formatReport({ ...completed, report: { schemaVersion: 3, content } })).toThrow(
      'The report has an unknown schema version',
    )
  })

  test('refuses a finished investigation without a report', () => {
    expect(() => formatReport({ ...completed, report: null })).toThrow('The investigation has no report')
  })

  test.each([
    ['no testOutput', { testOutput: undefined }],
    ['testOutput as text', { testOutput: 'true' }],
    ['no summary', { summary: undefined }],
    ['no window', { window: null }],
    ['a window without an end', { window: { from: '2026-12-29T10:00:00Z' } }],
    ['observations that are not a list', { observations: {} }],
    ['an observation without evidence', { observations: [{ text: 'planted' }] }],
    ['a next step that is not text', { nextSteps: [1] }],
    ['a model that is not text', { model: 4 }],
    ['no data gaps', { dataGaps: undefined }],
  ])('refuses content with %s', (_name, changes) => {
    expect(() => formatReport(withContent(changes))).toThrow('The report does not have the expected content')
  })

  test('no stored value but the title starts a line, even one that copies a heading', () => {
    // U+2800 looks blank but is no white space, so it keeps the columns apart.
    const heading = `Hypothesis 1${'\u2800'.repeat(17)}Evidence: STRONG`
    const text = formatReport({
      ...withContent({ summary: heading, nextSteps: [heading], dataGaps: [heading] }),
      evidence: [{ ...pool412, summary: heading }],
      hypotheses: [{ id: randomUUID(), statement: heading, strength: 'weak', supports: ['E1'], contradicts: ['E1'] }],
    })
    expect(text.split(heading)).toHaveLength(7)
    expect(text.split('\n').filter((line) => /^\S/.test(line))).toEqual([
      'TEST OUTPUT: written by the fake model, not a real analysis',
      'Payment API latency          sev2   completed',
      'Window 2026-12-29 10:00-10:30 UTC   payment-service / production',
      'Hypothesis 1                 Evidence: WEAK',
      'Evidence',
      'Next steps',
      'Data gaps',
    ])
  })

  test('removes control characters from everything it prints', () => {
    // Every C0 control, DEL and C1 control, every bidirectional control, invisible characters (zero-width,
    // soft hyphen, tag), the other line breaks, and enough spaces to push what follows onto a new line of the terminal.
    const controls = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).filter(
      (char) => char < ' ' || char > '~',
    )
    const bidi = [...'\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069']
    const invisible = ['\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u{e0041}']
    const all = [...controls, ...bidi, ...invisible, '\u2028', '\u2029'].join('')
    const hostile = (name: string) => `${name}${all}${' '.repeat(500)}!`
    const evidence = {
      ...pool412,
      label: hostile('label'),
      id: hostile('id'),
      source: hostile('source'),
      summary: hostile('evidence'),
      sourceIds: [hostile('log')],
    }
    const investigation: LoadedInvestigation = {
      ...withContent({ summary: hostile('summary'), nextSteps: [hostile('step')], dataGaps: [hostile('gap'), 'b'] }),
      title: hostile('title'),
      severity: hostile('severity'),
      service: hostile('service'),
      environment: hostile('environment'),
      evidence: [evidence],
      hypotheses: [
        {
          id: hostile('hypothesis'),
          statement: hostile('statement'),
          strength: hostile('strength'),
          supports: [evidence.label],
          contradicts: [evidence.label],
        },
      ],
    }
    const text = formatReport(investigation)
    expect(text.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u)
    expect(text).not.toMatch(/ {40}/)
    expect(text.split('\n')).toHaveLength(formatReport(completed).split('\n').length)
    for (const name of ['title', 'summary', 'statement', 'evidence', 'log', 'step', 'gap']) {
      expect(text).toContain(`${name} !`)
    }
  })
})

describe('loadInvestigation', () => {
  const admin = new Client({ connectionString: testUrls.admin })
  const pool = new Pool({ connectionString: testUrls.migrator })
  const tenants = new TenantDatabase(pool)
  let a: Organization
  let b: Organization

  beforeAll(async () => {
    await admin.connect()
    a = await createOrganization(admin, fixtures)
    b = await createOrganization(admin, fixtures)
  })

  afterAll(async () => {
    await Promise.all([admin.end(), pool.end()])
  })

  test('reads an investigation with everything that belongs to it, in order', async () => {
    const { rows } = a
    const evidenceIds: Record<string, string> = { E1: rows.investigation_evidence! }
    for (const label of ['E10', 'E2']) {
      const inserted = await admin.query<{ id: string }>(
        `insert into investigation_evidence
           (organization_id, investigation_id, label, source, summary, query, source_ids, record_count)
         values ($1, $2, $3, 'metrics', $3, '{}', $4, 7) returning id`,
        [a.id, rows.investigations, label, LOG_IDS],
      )
      evidenceIds[label] = inserted.rows[0]!.id
    }
    const second = await admin.query<{ id: string }>(
      `insert into investigation_hypotheses (organization_id, investigation_id, position, statement, strength)
       values ($1, $2, 2, 'Second', 'weak') returning id`,
      [a.id, rows.investigations],
    )
    for (const [label, relation] of [
      ['E10', 'supports'],
      ['E2', 'supports'],
      ['E1', 'contradicts'],
    ] as const) {
      await admin.query(
        `insert into hypothesis_evidence (organization_id, investigation_id, hypothesis_id, evidence_id, relation)
         values ($1, $2, $3, $4, $5)`,
        [a.id, rows.investigations, second.rows[0]!.id, evidenceIds[label], relation],
      )
    }
    await admin.query('update investigation_reports set content = $1 where investigation_id = $2', [
      content,
      rows.investigations,
    ])
    await admin.query(`update investigations set status = 'completed' where id = $1`, [rows.investigations])

    const investigation = await loadInvestigation(tenants, {
      organizationId: a.id,
      investigationId: rows.investigations!,
    })
    expect(investigation).toMatchObject({
      severity: 'sev2',
      from: new Date('2026-01-01T10:00:00Z'),
      to: new Date('2026-01-01T11:00:00Z'),
      status: 'completed',
      errorCode: null,
      report: { schemaVersion: 1, content },
      hypotheses: [
        { id: rows.investigation_hypotheses, strength: 'moderate', supports: ['E1'], contradicts: [] },
        { id: second.rows[0]!.id, statement: 'Second', strength: 'weak', supports: ['E2', 'E10'], contradicts: ['E1'] },
      ],
      evidence: [
        { label: 'E1', id: evidenceIds.E1, source: 'logs', recordCount: 1, sourceIds: [rows.application_logs] },
        { label: 'E2', id: evidenceIds.E2, source: 'metrics', recordCount: 7, sourceIds: LOG_IDS },
        { label: 'E10', id: evidenceIds.E10 },
      ],
    })
    expect(formatReport(investigation)).toContain('The connection pool ran out.')
  })

  test('finds neither an unknown investigation nor one of another organization', async () => {
    for (const investigationId of [randomUUID(), b.rows.investigations!]) {
      await expect(loadInvestigation(tenants, { organizationId: a.id, investigationId })).rejects.toThrow(
        'No investigation has that ID',
      )
    }
  })
})
