import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { captureOutput, type Http, queryAsAdmin, startApp, waitUntilBlocked } from '../test-app.js'
import {
  addResult,
  addWorkspace,
  CONTENT,
  create,
  errorBody,
  holding,
  type Incident,
  join,
  type Member,
  send,
  start,
} from './workspace.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await app.close()
})

interface Investigation {
  id: string
  incidentId: string
  parentInvestigationId: string | null
  note: string | null
  status: string
  errorCode: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

const LOCK_INCIDENT = 'select from incidents where id = $1 for no key update'
const TIME = expect.stringMatching(/^\d{4}-.*Z$/) as string

const get = (path: string, { cookie }: Member) => send(http, 'get', path, cookie)

function setStatus({ id }: Incident, status: string) {
  return queryAsAdmin('update incidents set status = $1 where id = $2', [status, id])
}

/** What is stored for an incident. The oldest first. */
async function stored({ id }: Incident) {
  const investigations = await queryAsAdmin<{ id: string; status: string; key: string | null; job: string | null }>(
    `select v.id, v.status, v.idempotency_key as key, j.status as job
     from investigations v left join jobs j on j.investigation_id = v.id where v.incident_id = $1 order by v.id`,
    [id],
  )
  const entries = await queryAsAdmin<{ action: string; target: string; details: object }>(
    `select action, target_id as target, details from audit_events
     where incident_id = $1 and action <> 'incident.created' order by id`,
    [id],
  )
  const [incident] = await queryAsAdmin<{ status: string }>('select status from incidents where id = $1', [id])
  return { status: incident!.status, investigations, entries }
}

test('starts an investigation and its job', async () => {
  const workspace = await addWorkspace(http)
  const { id, engineer } = workspace
  const viewer = await join(http, id, 'viewer')
  const incident = await create(http, workspace)
  await start(http, viewer, incident.id, 'first').expect(403)

  // In capitals, because the answer must have the ID as it is stored.
  const response = await start(http, engineer, incident.id.toUpperCase(), 'first').expect(201)
  const first = response.body as Investigation
  expect(first).toEqual({
    id: expect.any(String) as string,
    incidentId: incident.id,
    parentInvestigationId: null,
    note: null,
    status: 'queued',
    errorCode: null,
    createdAt: TIME,
    startedAt: null,
    finishedAt: null,
  })
  const started = { action: 'investigation.started', target: first.id, details: {} }
  const changed = { action: 'incident.status_changed', target: incident.id, details: { from: 'open', to: 'investigating' } }
  expect(await stored(incident)).toEqual({
    status: 'investigating',
    investigations: [{ id: first.id, status: 'queued', key: 'first', job: 'queued' }],
    entries: [started, changed],
  })

  // The status does not change again, so it gets no second entry.
  const second = (await start(http, engineer, incident.id, '~!"#').expect(201)).body as Investigation
  expect((await stored(incident)).entries).toEqual([started, changed, { ...started, target: second.id }])

  expect((await get(`investigations/${first.id}`, viewer).expect(200)).body).toEqual(first)
  expect((await get(`incidents/${incident.id}`, viewer).expect(200)).body).toEqual({
    ...incident,
    status: 'investigating',
    investigations: [second, first],
  })
})

test('an incident shows its newest 20 investigations', async () => {
  const workspace = await addWorkspace(http)
  const [incident, other] = [await create(http, workspace), await create(http, workspace)]
  const rows = await queryAsAdmin<{ id: string }>(
    `insert into investigations (organization_id, incident_id) select $1, $2 from generate_series(1, 21) returning id`,
    [workspace.id, incident.id],
  )
  await start(http, workspace.engineer, other.id, 'elsewhere').expect(201)
  const { investigations } = (await get(`incidents/${incident.id}`, workspace.engineer).expect(200)).body as {
    investigations: Investigation[]
  }
  const newest = rows.map(({ id }) => id).sort().reverse()
  expect(investigations.map(({ id }) => id)).toEqual(newest.slice(0, 20))
})

test('a repeated key returns the first investigation', async () => {
  const workspace = await addWorkspace(http)
  const { engineer, admin } = workspace
  const incident = await create(http, workspace)
  const output = captureOutput()
  const first = (await start(http, engineer, incident.id, 'planted-key').expect(201)).body as Investigation
  const before = await stored(incident)
  // Also by somebody else: the key belongs to the organization.
  for (const member of [engineer, admin]) {
    expect((await start(http, member, incident.id.toUpperCase(), 'planted-key').expect(200)).body).toEqual(first)
  }
  expect(await stored(incident)).toEqual(before)
  expect(before.investigations).toHaveLength(1)

  await setStatus(incident, 'closed')
  await queryAsAdmin(`update investigations set status = 'running' where id = $1`, [first.id])
  const later = await start(http, engineer, incident.id, 'planted-key').expect(200)
  expect(later.body).toEqual({ ...first, status: 'running' })
  const after = await stored(incident)
  expect(after.status).toBe('closed')
  expect(after.entries).toEqual(before.entries)
  expect((await start(http, engineer, incident.id, 'another').expect(409)).body).toEqual(errorBody('incident_closed'))

  const places = [output.text(), JSON.stringify(after.entries), later.text]
  for (const text of places) expect(text).not.toContain('planted-key')
})

test('ten equal requests at the same moment start one investigation', async () => {
  const workspace = await addWorkspace(http)
  const incident = await create(http, workspace)
  const { answers } = await holding(LOCK_INCIDENT, incident.id, async () => {
    const waiting = Array.from({ length: 10 }, () =>
      start(http, workspace.engineer, incident.id, 'same').then((answer) => answer),
    )
    await waitUntilBlocked('', 10)
    return { answers: waiting }
  })
  const responses = await Promise.all(answers)
  expect(responses.map(({ status }) => status).sort()).toEqual([...Array<number>(9).fill(200), 201])
  expect(new Set(responses.map(({ body }) => (body as Investigation).id)).size).toBe(1)
  const { investigations, entries } = await stored(incident)
  expect(investigations).toHaveLength(1)
  expect(entries.map(({ action }) => action)).toEqual(['investigation.started', 'incident.status_changed'])
})

test('a key used for another incident is refused', async () => {
  const [workspace, elsewhere] = [await addWorkspace(http), await addWorkspace(http)]
  const { engineer } = workspace
  const [incident, other] = [await create(http, workspace), await create(http, workspace)]
  await start(http, engineer, incident.id, 'planted').expect(201)
  const before = await stored(other)
  for (const status of ['open', 'closed']) {
    await setStatus(other, status)
    const refused = await start(http, engineer, other.id, 'planted').expect(409)
    expect(refused.body).toEqual(errorBody('idempotency_key_reused'))
    expect(refused.text).not.toContain('planted')
  }
  expect(await stored(other)).toEqual({ ...before, status: 'closed' })
  // The key says nothing about an incident that does not exist.
  await start(http, engineer, randomUUID(), 'planted').expect(404)

  const foreign = await create(http, elsewhere)
  await start(http, elsewhere.engineer, foreign.id, 'planted').expect(201)
})

test('a key used for two incidents at the same moment starts one investigation', async () => {
  const workspace = await addWorkspace(http)
  const { id, engineer } = workspace
  const [incident, other] = [await create(http, workspace), await create(http, workspace)]
  // An audit entry points to the organization, so the first request stops there, after it has used the key.
  const { answers } = await holding('select from organizations where id = $1 for update', id, async () => {
    const first = start(http, engineer, incident.id, 'same').then((answer) => answer)
    await waitUntilBlocked('insert into "audit_events"')
    const second = start(http, engineer, other.id, 'same').then((answer) => answer)
    // It found no such key, and now waits for the first request at the unique key itself.
    await waitUntilBlocked('insert into "investigations"')
    return { answers: [first, second] }
  })
  const [first, second] = await Promise.all(answers)
  expect(first!.status).toBe(201)
  expect(second!.status).toBe(409)
  expect(second!.body).toEqual(errorBody('idempotency_key_reused'))
  expect((await stored(incident)).investigations).toHaveLength(1)
  expect(await stored(other)).toEqual({ status: 'open', investigations: [], entries: [] })
})

test('the key is required', async () => {
  const workspace = await addWorkspace(http)
  const { cookie } = workspace.engineer
  const incident = await create(http, workspace)
  const path = `incidents/${incident.id}/investigations`
  const request = () => send(http, 'post', path, cookie, {})
  // Node sends one header line for each item of a list.
  const twoLines = ['planted', 'again'] as unknown as string
  for (const refused of [
    request(),
    ...['', ' ', 'planted key', 'planted,\tkey', 'planted\u00e9', 'x'.repeat(201), twoLines].map((key) =>
      request().set('Idempotency-Key', key),
    ),
  ]) {
    const response = await refused.expect(400)
    expect(response.body).toEqual(errorBody('idempotency_key_required'))
    expect(response.text).not.toContain('planted')
  }
  for (const body of [{ planted: 1 }, []]) {
    const response = await send(http, 'post', path, cookie, body).set('Idempotency-Key', 'key').expect(400)
    expect(response.body).toEqual(errorBody('invalid_request'))
    expect(response.text).not.toContain('planted')
  }
  expect(await stored(incident)).toEqual({ status: 'open', investigations: [], entries: [] })
  await request().set('Idempotency-Key', 'x'.repeat(200)).expect(201)
})

test.each([
  { first: 'closing', closing: [200], starting: [409, 'incident_closed'], status: 'closed', count: 0 },
  { first: 'starting', closing: [409, 'invalid_transition'], starting: [201], status: 'investigating', count: 1 },
])('closing and starting at the same moment, $first first', async ({ first, closing, starting, status, count }) => {
  const workspace = await addWorkspace(http)
  const { engineer } = workspace
  const incident = await create(http, workspace)
  await setStatus(incident, 'resolved')
  const requests = {
    closing: () => send(http, 'patch', `incidents/${incident.id}`, engineer.cookie, { status: 'closed' }),
    starting: () => start(http, engineer, incident.id, 'key'),
  }
  const order = first === 'closing' ? (['closing', 'starting'] as const) : (['starting', 'closing'] as const)
  const { answers } = await holding(LOCK_INCIDENT, incident.id, async () => {
    const waiting = []
    for (const [index, name] of order.entries()) {
      waiting.push(requests[name]().then((answer) => ({ name, answer })))
      // One after the other, because the lock is given in the order of asking.
      await waitUntilBlocked('', index + 1)
    }
    return { answers: waiting }
  })
  const expected = { closing, starting }
  for (const { name, answer } of await Promise.all(answers)) {
    const code = (answer.body as { error?: { code: string } }).error?.code
    expect([answer.status, ...(code ? [code] : [])], name).toEqual(expected[name])
  }
  const after = await stored(incident)
  expect(after.status).toBe(status)
  expect(after.investigations).toHaveLength(count)
  expect(after.entries.filter(({ action }) => action === 'incident.status_changed')).toMatchObject([
    { details: { from: 'resolved', to: status } },
  ])
})

test.each(['completed', 'inconclusive'])('follows up on an investigation that is %s', async (status) => {
  const workspace = await addWorkspace(http)
  const { engineer } = workspace
  const incident = await create(http, workspace)
  const { id: parentId } = await addResult(workspace.id, incident.id, { status })
  const output = captureOutput()
  const secret = 'password=planted-hunter2'
  const body = { parentInvestigationId: parentId.toUpperCase(), note: `  Look at the cache. ${secret}  ` }
  const response = await start(http, engineer, incident.id, 'first', body).expect(201)
  const followUp = response.body as Investigation
  expect(followUp.parentInvestigationId).toBe(parentId)
  expect(followUp.note).toMatch(/^Look at the cache\. /)
  // The same again, and without a note.
  expect((await start(http, engineer, incident.id, 'first', body).expect(200)).body).toEqual(followUp)
  const plain = await start(http, engineer, incident.id, 'second', { ...body, note: null }).expect(201)
  expect(plain.body).toMatchObject({ parentInvestigationId: parentId, note: null })

  const { entries } = await stored(incident)
  expect(entries.filter(({ action }) => action === 'investigation.started').map(({ details }) => details)).toEqual([{}, {}])
  const rows = await queryAsAdmin('select * from investigations where incident_id = $1', [incident.id])
  for (const text of [response.text, JSON.stringify(rows), JSON.stringify(entries), output.text()]) {
    expect(text).not.toContain('planted')
  }
  expect(JSON.stringify(entries) + output.text()).not.toContain('cache')
})

test('a key with another parent or note is refused', async () => {
  const workspace = await addWorkspace(http)
  const { engineer } = workspace
  const incident = await create(http, workspace)
  const [first, second] = [await addResult(workspace.id, incident.id), await addResult(workspace.id, incident.id)]
  const body = { parentInvestigationId: first.id, note: 'planted' }
  await start(http, engineer, incident.id, 'key', body).expect(201)
  await start(http, engineer, incident.id, 'plain').expect(201)
  const before = await stored(incident)
  for (const [key, other] of [
    ['key', {}],
    ['key', { ...body, note: 'another' }],
    ['key', { ...body, note: null }],
    ['key', { ...body, parentInvestigationId: second.id }],
    ['plain', body],
  ] as const) {
    const refused = await start(http, engineer, incident.id, key, other).expect(409)
    expect(refused.body).toEqual(errorBody('idempotency_key_reused'))
    expect(refused.text).not.toContain('planted')
  }
  expect(await stored(incident)).toEqual(before)
})

test('refuses a parent that has no result, and a wrong note', async () => {
  const [workspace, elsewhere] = [await addWorkspace(http), await addWorkspace(http)]
  const { engineer } = workspace
  const [incident, other] = [await create(http, workspace), await create(http, workspace)]
  const foreign = await create(http, elsewhere)
  const parent = await addResult(workspace.id, incident.id)
  const unfinished = []
  for (const status of ['queued', 'running', 'failed', 'cancelled']) {
    unfinished.push((await addResult(workspace.id, incident.id, { status })).id)
  }
  const before = await stored(incident)
  const refuse = async (body: object, status: number, code: string) => {
    const response = await start(http, engineer, incident.id, randomUUID(), body).expect(status)
    expect(response.body).toMatchObject(errorBody(code))
    expect(response.text).not.toContain('planted')
  }
  for (const parentInvestigationId of unfinished) await refuse({ parentInvestigationId }, 409, 'parent_not_finished')
  for (const parentInvestigationId of [
    (await addResult(workspace.id, other.id)).id,
    (await addResult(elsewhere.id, foreign.id)).id,
    randomUUID(),
    'planted',
  ]) {
    await refuse({ parentInvestigationId, note: 'planted' }, 404, 'not_found')
  }
  await refuse({ note: 'planted' }, 400, 'invalid_request')
  for (const note of ['', '  ', 'x'.repeat(501), 'planted\u0000', 1, {}]) {
    await refuse({ parentInvestigationId: parent.id, note }, 400, 'invalid_request')
  }
  await refuse({ parentInvestigationId: 1 }, 400, 'invalid_request')
  expect(await stored(incident)).toEqual(before)

  await setStatus(incident, 'closed')
  await refuse({ parentInvestigationId: parent.id }, 409, 'incident_closed')
  await setStatus(incident, 'open')
  await start(http, engineer, incident.id, 'long', { parentInvestigationId: parent.id, note: 'é'.repeat(500) }).expect(201)
})

const cancel = (id: string, { cookie }: Member, body: object = {}) =>
  send(http, 'post', `investigations/${id}/cancel`, cookie, body)

/** As a worker that has claimed it. */
async function setRunning(id: string) {
  await queryAsAdmin(`update investigations set status = 'running', started_at = now() where id = $1`, [id])
  await queryAsAdmin(
    `update jobs set status = 'running', attempts = 1, lease_token = gen_random_uuid(),
       lease_expires_at = now() + interval '1 minute' where investigation_id = $1`,
    [id],
  )
}

test.each(['queued', 'running', 'waiting to start again'])('cancels an investigation that is %s', async (state) => {
  const workspace = await addWorkspace(http)
  const { engineer } = workspace
  const viewer = await join(http, workspace.id, 'viewer')
  const incident = await create(http, workspace)
  const { id } = (await start(http, engineer, incident.id, 'first').expect(201)).body as Investigation
  if (state === 'running') await setRunning(id)
  if (state === 'waiting to start again') {
    await queryAsAdmin(`update investigations set error_code = 'llm_error' where id = $1`, [id])
  }
  const before = await stored(incident)
  await cancel(id, viewer).expect(403)
  const refused = await cancel(id, engineer, { planted: 1 }).expect(400)
  expect(refused.body).toEqual(errorBody('invalid_request'))
  expect(await stored(incident)).toEqual(before)

  const body = (await cancel(id, engineer).expect(200)).body as Investigation
  expect(body).toMatchObject({ id, incidentId: incident.id, status: 'cancelled', errorCode: null, finishedAt: TIME })
  const after = await stored(incident)
  expect(after).toEqual({
    // The incident goes on.
    status: 'investigating',
    investigations: [{ id, status: 'cancelled', key: 'first', job: 'cancelled' }],
    entries: [...before.entries, { action: 'investigation.cancelled', target: id, details: {} }],
  })
  const jobs = await queryAsAdmin(
    'select lease_token, lease_expires_at, finished_at is not null as finished from jobs where investigation_id = $1',
    [id],
  )
  expect(jobs).toEqual([{ lease_token: null, lease_expires_at: null, finished: true }])

  // Again changes nothing.
  expect((await cancel(id, engineer).expect(200)).body).toEqual(body)
  expect(await stored(incident)).toEqual(after)
  await start(http, engineer, incident.id, 'second').expect(201)
})

test('cancels only what has not ended, in its own organization', async () => {
  const [workspace, elsewhere] = [await addWorkspace(http), await addWorkspace(http)]
  const { engineer } = workspace
  const incident = await create(http, workspace)
  const { id } = (await start(http, engineer, incident.id, 'key').expect(201)).body as Investigation
  const before = await stored(incident)
  await cancel(id, elsewhere.engineer).expect(404)
  await cancel(randomUUID(), engineer).expect(404)
  expect((await cancel('planted', engineer).expect(404)).text).not.toContain('planted')
  expect(await stored(incident)).toEqual(before)

  for (const status of ['completed', 'inconclusive', 'failed']) {
    await queryAsAdmin('update investigations set status = $1 where id = $2', [status, id])
    expect((await cancel(id, engineer).expect(409)).body).toEqual(errorBody('investigation_finished'))
    expect((await stored(incident)).entries).toEqual(before.entries)
  }
})

test('a result that is being saved wins over cancelling', async () => {
  const workspace = await addWorkspace(http)
  const incident = await create(http, workspace)
  const { id } = (await start(http, workspace.engineer, incident.id, 'key').expect(201)).body as Investigation
  await setRunning(id)
  const save = `update investigations set status = 'completed', finished_at = now() where id = $1`
  const { answer } = await holding(save, id, async () => {
    const waiting = cancel(id, workspace.engineer).then((response) => response)
    await waitUntilBlocked('')
    return { answer: waiting }
  })
  expect((await answer).status).toBe(409)
  expect((await stored(incident)).investigations).toMatchObject([{ status: 'completed', job: 'running' }])
})

test('shows each status', async () => {
  const workspace = await addWorkspace(http)
  const viewer = await join(http, workspace.id, 'viewer')
  const incident = await create(http, workspace)
  const { id } = (await start(http, workspace.engineer, incident.id, 'key').expect(201)).body as Investigation
  for (const [status, errorCode] of [
    ['queued', null],
    ['running', null],
    ['failed', 'llm_unavailable'],
    ['cancelled', null],
  ]) {
    await queryAsAdmin('update investigations set status = $1, error_code = $2 where id = $3', [status, errorCode, id])
    expect((await get(`investigations/${id}`, viewer).expect(200)).body).toMatchObject({ id, status, errorCode })
    const refused = await get(`investigations/${id}/report`, viewer).expect(409)
    expect(refused.body).toEqual(errorBody('no_report'))
  }
  for (const status of ['completed', 'inconclusive']) {
    const result = await addResult(workspace.id, incident.id, { status })
    expect((await get(`investigations/${result.id}`, viewer).expect(200)).body).toEqual({
      id: result.id,
      incidentId: incident.id,
      parentInvestigationId: null,
      note: null,
      status,
      errorCode: null,
      createdAt: TIME,
      startedAt: '2026-12-28T11:00:00.000Z',
      finishedAt: '2026-12-28T11:01:00.000Z',
    })
    await get(`investigations/${result.id}/report`, viewer).expect(200)
  }
})

test('returns the report with its evidence and reviews', async () => {
  const workspace = await addWorkspace(http)
  const { id, engineer, admin } = workspace
  const viewer = await join(http, id, 'viewer')
  const incident = await create(http, workspace)
  const { model, ...withoutModel } = CONTENT
  const { timeline, ...withoutTimeline } = withoutModel
  for (const { schemaVersion, content, expected } of [
    { schemaVersion: 2, content: CONTENT, expected: { testOutput: false, model, timeline } },
    {
      schemaVersion: 2,
      content: { ...CONTENT, testOutput: true, model: null, timeline: [{ ...timeline[0]!, planted: 1 }] },
      expected: { testOutput: true, model: null, timeline },
    },
    // From before Phase 11. Whatever else is stored stays inside.
    {
      schemaVersion: 1,
      content: { ...withoutTimeline, planted: 1 },
      expected: { testOutput: false, model: null, timeline: [] },
    },
  ]) {
    const result = await addResult(id, incident.id, { content, schemaVersion })
    const [first, second] = result.hypotheses
    const review = async ({ cookie }: Member, body: object) =>
      (await send(http, 'post', `hypotheses/${first}/reviews`, cookie, body).expect(201)).body as object
    const older = await review(engineer, { decision: 'accepted' })
    const newer = await review(admin, { decision: 'confirmed', note: 'Seen in the pool metrics' })

    const response = await get(`investigations/${result.id}/report`, viewer).expect(200)
    expect(response.body).toEqual({
      ...expected,
      summary: CONTENT.summary,
      window: CONTENT.window,
      observations: CONTENT.observations,
      hypotheses: [
        {
          id: first,
          statement: 'Statement 1 \u001b[31m',
          strength: 'strong',
          supports: ['E1', 'E10'],
          contradicts: ['E2'],
          reviews: [newer, older],
        },
        { id: second, statement: 'Statement 2 \u001b[31m', strength: 'weak', supports: [], contradicts: [], reviews: [] },
      ],
      evidence: ['E1', 'E2', 'E10'].map((label, index) => ({
        id: result.evidence[index],
        label,
        source: 'logs',
        summary: `Summary of ${label} \u001b[31m`,
        recordCount: 412,
      })),
      nextSteps: CONTENT.nextSteps,
      dataGaps: CONTENT.dataGaps,
    })
    expect(response.text).not.toContain('@')
  }
})

test('returns the steps of the newest run, also while it works', async () => {
  const workspace = await addWorkspace(http)
  const viewer = await join(http, workspace.id, 'viewer')
  const incident = await create(http, workspace)
  const { id } = (await start(http, workspace.engineer, incident.id, 'key').expect(201)).body as Investigation
  const steps = async () => (await get(`investigations/${id}/steps`, viewer).expect(200)).body as object
  expect(await steps()).toEqual({ attempt: null, steps: [] })

  const addStep = (run: string, attempt: number, position: number, tool: string | null) =>
    queryAsAdmin(
      `insert into investigation_steps
         (organization_id, investigation_id, run_id, attempt, position, kind, tool, service, status, evidence_count, started_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'succeeded', $9, now())`,
      [workspace.id, id, run, attempt, position, ...(tool ? ['tool', tool, 'payment-service', 3] : ['plan', null, null, null])],
    )
  const [first, second] = [randomUUID(), randomUUID()]
  const plan = { kind: 'plan', tool: null, service: null, status: 'succeeded', evidenceCount: null }
  const tool = { ...plan, kind: 'tool', tool: 'search_logs', service: 'payment-service', evidenceCount: 3 }
  const times = { startedAt: TIME, finishedAt: TIME }
  await addStep(first, 1, 1, null)
  await addStep(first, 1, 2, 'search_logs')
  const both = [
    { position: 1, ...plan, ...times },
    { position: 2, ...tool, ...times },
  ]
  expect(await steps()).toEqual({ attempt: 1, steps: both })
  // The job was given back, so the number of the attempt is the same.
  await addStep(second, 1, 1, null)
  expect(await steps()).toEqual({ attempt: 1, steps: both.slice(0, 1) })
  await addStep(randomUUID(), 2, 1, 'search_logs')
  expect(await steps()).toEqual({ attempt: 2, steps: [{ position: 1, ...tool, ...times }] })
})

test('returns one piece of evidence', async () => {
  const workspace = await addWorkspace(http)
  const viewer = await join(http, workspace.id, 'viewer')
  const incident = await create(http, workspace)
  const { id, evidence } = await addResult(workspace.id, incident.id)
  const item = {
    id: evidence[0],
    label: 'E1',
    source: 'logs',
    summary: 'Summary of E1 \u001b[31m',
    excerpt: 'unable to acquire connection \u001b[31m',
    query: { severity: ['ERROR'], limit: 5 },
    recordCount: 412,
    sourceIds: ['01900000-0000-7000-8000-00000000000a'],
  }
  expect((await get(`investigations/${id}/evidence/${evidence[0]}`, viewer).expect(200)).body).toEqual(item)
  const second = await get(`investigations/${id}/evidence/${evidence[1]}`, viewer).expect(200)
  expect(second.body).toEqual({ ...item, id: evidence[1], label: 'E2', summary: 'Summary of E2 \u001b[31m', excerpt: null })
})

test('a report with unexpected content is an internal error', async () => {
  const workspace = await addWorkspace(http)
  const incident = await create(http, workspace)
  const missing = await addResult(workspace.id, incident.id)
  await queryAsAdmin('delete from investigation_reports where investigation_id = $1', [missing.id])
  const broken = [
    missing,
    await addResult(workspace.id, incident.id, { content: { ...CONTENT, summary: 'planted', testOutput: 'planted' } }),
    await addResult(workspace.id, incident.id, { content: { ...CONTENT, summary: 'planted' }, schemaVersion: 3 }),
  ]
  const output = captureOutput()
  const answers = []
  for (const { id } of broken) answers.push(await get(`investigations/${id}/report`, workspace.engineer))
  const logged = output.text()
  vi.restoreAllMocks()

  for (const { status, body } of answers) {
    expect(status).toBe(500)
    expect(body).toEqual({ error: { code: 'internal_error', message: 'Something went wrong' } })
  }
  expect(logged.match(/Unexpected error Error at GET \/v1\/investigations\/:id\/report/g)).toHaveLength(3)
  expect(logged).not.toContain('planted')
})

test('another organization’s investigation, evidence and hypothesis do not exist', async () => {
  const [workspace, other] = [await addWorkspace(http), await addWorkspace(http)]
  const { engineer } = workspace
  const [incident, foreignIncident] = [await create(http, workspace), await create(http, other)]
  const [own, second] = [await addResult(workspace.id, incident.id), await addResult(workspace.id, incident.id)]
  const foreign = await addResult(other.id, foreignIncident.id)

  const responses = []
  for (const id of [foreign.id, randomUUID(), 'not-an-id']) {
    responses.push(
      await get(`investigations/${id}`, engineer),
      await get(`investigations/${id}/report`, engineer),
      await get(`investigations/${id}/steps`, engineer),
      await get(`investigations/${id}/evidence/${foreign.evidence[0]}`, engineer),
      await get(`investigations/${id}/evidence/${own.evidence[0]}`, engineer),
    )
  }
  for (const id of [foreign.evidence[0], second.evidence[0], randomUUID(), 'not-an-id']) {
    responses.push(await get(`investigations/${own.id}/evidence/${id}`, engineer))
  }
  for (const id of [foreign.hypotheses[0], randomUUID(), 'not-an-id']) {
    responses.push(await send(http, 'post', `hypotheses/${id}/reviews`, engineer.cookie, { decision: 'accepted' }))
  }
  for (const id of [foreignIncident.id, randomUUID(), 'not-an-id']) {
    responses.push(await start(http, engineer, id, 'key'))
  }
  for (const response of responses) {
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
  }
  expect((await stored(foreignIncident)).investigations).toHaveLength(1)
  expect((await stored(foreignIncident)).entries).toEqual([])
})
