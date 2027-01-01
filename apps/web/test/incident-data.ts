import type { Incident, IncidentDetail, Investigation, Report, Steps, TimelineEntry } from '@/lib/types'

export const INCIDENT_ID = '01900000-0000-7000-8000-000000000041'
export const SHOP = {
  id: '01900000-0000-7000-8000-000000000011',
  name: 'shop',
  createdAt: '2027-01-01T08:00:00.000Z',
  attributes: [],
  environments: [
    { id: 'e1', name: 'production' },
    { id: 'e2', name: 'staging' },
  ],
  dependsOn: [],
  usedBy: [],
}
export const STOCK = { ...SHOP, id: '01900000-0000-7000-8000-000000000012', name: 'stock', environments: [{ id: 'e3', name: 'live' }] }

export const incident = (changes: Partial<Incident> = {}): Incident => ({
  id: INCIDENT_ID,
  number: 14,
  title: 'Payments are slow',
  severity: 'sev2',
  status: 'open',
  service: { id: SHOP.id, name: 'shop' },
  environment: { id: 'e1', name: 'production' },
  from: '2027-01-01T10:00:00.000Z',
  to: '2027-01-01T10:30:00.000Z',
  createdAt: '2027-01-01T10:31:00.000Z',
  ...changes,
})

export const detail = (changes: Partial<IncidentDetail> = {}): IncidentDetail => ({ ...incident(), investigations: [], ...changes })

let entries = 0
export const entry = (action: string, changes: Partial<TimelineEntry> = {}): TimelineEntry => ({
  id: `entry-${++entries}`,
  action,
  createdAt: '2027-01-01T10:31:00.000Z',
  actor: { type: 'user', name: 'Ada' },
  targetId: INCIDENT_ID,
  details: {},
  ...changes,
})

export const INVESTIGATION_ID = '01900000-0000-7000-8000-000000000051'
export const investigation = (changes: Partial<Investigation> = {}): Investigation => ({
  id: INVESTIGATION_ID,
  incidentId: INCIDENT_ID,
  parentInvestigationId: null,
  note: null,
  status: 'running',
  errorCode: null,
  createdAt: '2027-01-01T10:40:00.000Z',
  startedAt: null,
  finishedAt: null,
  ...changes,
})

type Step = Steps['steps'][number]

export const step = (kind: string, changes: Partial<Step> = {}): Step => ({
  position: 1,
  kind,
  tool: null,
  service: null,
  status: 'succeeded',
  evidenceCount: null,
  startedAt: '2027-01-01T10:40:01.000Z',
  finishedAt: '2027-01-01T10:40:02.000Z',
  ...changes,
})

export const report = (changes: Partial<Report> = {}): Report => ({
  testOutput: false,
  model: 'qwen3.5:4b',
  summary: 'The pool ran out of connections',
  window: { from: '2027-01-01T10:00:00Z', to: '2027-01-01T10:30:00Z' },
  observations: [],
  hypotheses: [],
  evidence: [],
  nextSteps: [],
  dataGaps: [],
  timeline: [],
  ...changes,
})

export const HYPOTHESIS_ID = '01900000-0000-7000-8000-000000000061'
export const hypothesis = (changes: Partial<Report['hypotheses'][number]> = {}): Report['hypotheses'][number] => ({
  id: HYPOTHESIS_ID,
  statement: 'The pool is too small',
  strength: 'moderate',
  supports: ['E1'],
  contradicts: [],
  reviews: [],
  ...changes,
})

export const evidence = (label: string, changes: Partial<Report['evidence'][number]> = {}): Report['evidence'][number] => ({
  id: `evidence-${label}`,
  label,
  source: 'logs',
  summary: `Summary of ${label}`,
  recordCount: 3,
  ...changes,
})
