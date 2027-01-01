import { Client } from 'pg'
import { expect } from 'vitest'
import type { Role } from '../../src/auth/session.js'
import { addMember, addOrganization, type Http, queryAsAdmin, signIn, WEB_ORIGIN } from '../test-app.js'
import { testUrls } from '../test-database.js'

// What the tests of the incident routes share.

export type Method = 'get' | 'post' | 'patch' | 'delete'

export function send(http: Http, method: Method, path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

export interface Member {
  id: string
  name: string
  cookie: string
}

export async function join(http: Http, organizationId: string, role: Role): Promise<Member> {
  const { id, name, email, password } = await addMember(organizationId, role)
  return { id, name, cookie: await signIn(http, email, password) }
}

export interface Service {
  id: string
  name: string
  environments: { id: string; name: string }[]
}

export async function addService(http: Http, admin: Member, name: string): Promise<Service> {
  const body = { name, environments: ['production'] }
  return (await send(http, 'post', 'services', admin.cookie, body).expect(201)).body as Service
}

export interface Workspace {
  id: string
  admin: Member
  engineer: Member
  service: Service
}

/** A new organization with an admin and an engineer, who are signed in, and one service. */
export async function addWorkspace(http: Http): Promise<Workspace> {
  const { id } = await addOrganization()
  const [admin, engineer] = [await join(http, id, 'admin'), await join(http, id, 'engineer')]
  return { id, admin, engineer, service: await addService(http, admin, 'payment-service') }
}

export interface Incident {
  id: string
  number: number
  title: string
  severity: string
  status: string
  service: { id: string; name: string }
  environment: { id: string; name: string }
  from: string
  to: string
  createdAt: string
}

/** The body of a request that creates an incident. */
export function incidentIn(service: Service, changes: object = {}) {
  return {
    environmentId: service.environments[0]!.id,
    title: 'Payment API latency',
    severity: 'sev2',
    from: '2026-12-28T10:00:00Z',
    to: '2026-12-28T10:30:00Z',
    ...changes,
  }
}

export async function create(http: Http, { engineer, service }: Workspace, changes: object = {}): Promise<Incident> {
  const response = await send(http, 'post', 'incidents', engineer.cookie, incidentIn(service, changes)).expect(201)
  return response.body as Incident
}

/** Starts an investigation. */
export function start(http: Http, { cookie }: Member, incidentId: string, key: string, body: object = {}) {
  return send(http, 'post', `incidents/${incidentId}/investigations`, cookie, body).set('Idempotency-Key', key)
}

/** What the worker stores with a report. */
export const CONTENT = {
  testOutput: false,
  model: 'qwen3.5:4b',
  summary: 'The connection pool ran out.',
  window: { from: '2026-12-28T10:00:00Z', to: '2026-12-28T10:30:00Z' },
  observations: [{ evidence: 'E1', text: '412 x "unable to acquire connection"' }],
  nextSteps: ['Check the pool size'],
  dataGaps: ['Traces are not collected'],
  timeline: [{ at: '2026-12-28T10:04:00Z', evidence: 'E1', text: '412 x "unable to acquire connection"' }],
}

export interface Result {
  id: string
  /** The IDs of E1, E2 and E10. */
  evidence: [string, string, string]
  /** The first has E1 and E10 for it and E2 against it. The second has nothing. */
  hypotheses: [string, string]
}

const SOURCE_ID = '01900000-0000-7000-8000-00000000000a'

/** A finished investigation with its results, as the worker saves them. Some texts have a color code. */
export async function addResult(
  organizationId: string,
  incidentId: string,
  { status = 'completed', content = CONTENT, schemaVersion = 2 }: { status?: string; content?: object; schemaVersion?: number } = {},
): Promise<Result> {
  const insert = async (table: string, row: Record<string, unknown>) => {
    const columns = ['organization_id', ...Object.keys(row)]
    const [created] = await queryAsAdmin<{ id: string }>(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map((_, index) => `$${index + 1}`).join(', ')})
       returning id`,
      [organizationId, ...Object.values(row)],
    )
    return created!.id
  }
  const id = await insert('investigations', {
    incident_id: incidentId,
    status,
    started_at: new Date('2026-12-28T11:00:00Z'),
    finished_at: new Date('2026-12-28T11:01:00Z'),
  })
  const evidence = []
  // Not in the order of their labels.
  for (const label of ['E1', 'E10', 'E2']) {
    evidence.push(
      await insert('investigation_evidence', {
        investigation_id: id,
        label,
        source: 'logs',
        summary: `Summary of ${label} \u001b[31m`,
        excerpt: label === 'E1' ? 'unable to acquire connection \u001b[31m' : null,
        query: { severity: ['ERROR'], limit: 5 },
        source_ids: [SOURCE_ID],
        record_count: 412,
      }),
    )
  }
  const [first, tenth, second] = evidence as [string, string, string]
  const hypotheses = []
  for (const position of [1, 2]) {
    hypotheses.push(
      await insert('investigation_hypotheses', {
        investigation_id: id,
        position,
        statement: `Statement ${position} \u001b[31m`,
        strength: position === 1 ? 'strong' : 'weak',
      }),
    )
  }
  for (const [evidenceId, relation] of [
    [tenth, 'supports'],
    [first, 'supports'],
    [second, 'contradicts'],
  ]) {
    const link = { investigation_id: id, hypothesis_id: hypotheses[0], evidence_id: evidenceId, relation }
    await insert('hypothesis_evidence', link)
  }
  await insert('investigation_reports', { investigation_id: id, schema_version: schemaVersion, content })
  return { id, evidence: [first, second, tenth], hypotheses: hypotheses as [string, string] }
}

/** Runs `work` while another transaction holds the lock that `query` takes, and releases it after `work`. */
export async function holding<T>(query: string, id: string, work: () => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: testUrls.admin })
  await client.connect()
  try {
    await client.query('begin')
    await client.query(query, [id])
    const result = await work()
    await client.query('commit')
    return result
  } finally {
    await client.end()
  }
}

export function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}
