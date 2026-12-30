import { randomUUID } from 'node:crypto'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { PLANTED_IN_WRITTEN } from '../redaction/planted-secrets.js'
import { captureOutput, type Http, queryAsAdmin, startApp, waitUntilBlocked } from '../test-app.js'
import * as workspaces from './workspace.js'
import {
  addService,
  errorBody,
  holding,
  type Incident,
  incidentIn,
  type Method,
  type Workspace,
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

const send = (method: Method, path: string, cookie: string, body?: object) =>
  workspaces.send(http, method, path, cookie, body)
const addWorkspace = () => workspaces.addWorkspace(http)
const create = (workspace: Workspace, changes?: object) => workspaces.create(http, workspace, changes)

function change({ engineer }: Workspace, { id }: Incident, body: object) {
  return send('patch', `incidents/${id}`, engineer.cookie, body)
}

async function find({ engineer }: Workspace, { id }: Incident): Promise<Incident> {
  return (await send('get', `incidents/${id}`, engineer.cookie).expect(200)).body as Incident
}

/** Not through the API, so that every status can be the first one. */
async function setStatus({ id }: Incident, status: string) {
  await queryAsAdmin('update incidents set status = $1 where id = $2', [status, id])
}

/** Everything a change could have touched. In one query, because the tests ask for it often. */
async function stateOf(organizationId: string) {
  const rowsOf = (table: string) =>
    `(select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]') from ${table} t where organization_id = $1)`
  const [state] = await queryAsAdmin<{ incidents: unknown[]; comments: unknown[]; entries: unknown[] }>(
    `select ${rowsOf('incidents')} as incidents, ${rowsOf('incident_comments')} as comments,
       ${rowsOf('audit_events')} as entries`,
    [organizationId],
  )
  return state!
}

/** What the log says about an incident after it was created. The oldest first. */
async function changesOf({ id }: Incident) {
  const rows = await queryAsAdmin<{ action: string; details: Record<string, unknown> }>(
    `select action, details from audit_events where incident_id = $1 and action <> 'incident.created' order by id`,
    [id],
  )
  return rows.map(({ action, details }) => [action, details] as const)
}

test('an engineer creates an incident, and a viewer reads it', async () => {
  const workspace = await addWorkspace()
  const { service } = workspace
  const viewer = await workspaces.join(http, workspace.id, 'viewer')
  const incident = await create(workspace, { title: '  Payment API latency ', from: '2026-12-28T12:00:00+02:00' })
  expect(incident).toEqual({
    id: expect.any(String) as string,
    number: 1,
    title: 'Payment API latency',
    severity: 'sev2',
    status: 'open',
    service: { id: service.id, name: service.name },
    environment: service.environments[0],
    from: '2026-12-28T10:00:00.000Z',
    to: '2026-12-28T10:30:00.000Z',
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
  })
  const found = await send('get', `incidents/${incident.id}`, viewer.cookie).expect(200)
  expect(found.body).toEqual({ ...incident, investigations: [] })
  expect((await send('get', 'incidents', viewer.cookie).expect(200)).body).toEqual({
    incidents: [incident],
    nextCursor: null,
  })
})

test('an incident whose answer fails does not exist', async () => {
  const workspace = await addWorkspace()
  const { id, engineer, service } = workspace
  const before = await stateOf(id)
  const query = Reflect.get(Client.prototype, 'query') as (this: Client, ...values: unknown[]) => unknown
  let failures = 0
  const failing = function (this: Client, ...values: unknown[]) {
    if (typeof values[0] !== 'string' || !values[0].includes('from "incidents" as "i"')) return query.apply(this, values)
    failures++
    return Promise.reject(new Error('The connection is lost'))
  }
  vi.spyOn(Client.prototype, 'query').mockImplementation(failing)
  await send('post', 'incidents', engineer.cookie, incidentIn(service)).expect(500)
  vi.restoreAllMocks()
  // Otherwise the client tries again and makes a second one.
  expect(failures).toBe(1)
  expect(await stateOf(id)).toEqual(before)
})

test('ten incidents created at the same moment get ten numbers without gaps', async () => {
  const workspace = await addWorkspace()
  const { id, engineer, service } = workspace
  const responses = await holding('select from organizations where id = $1 for no key update', id, async () => {
    const answers = Array.from({ length: 10 }, () =>
      send('post', 'incidents', engineer.cookie, incidentIn(service)).then((answer) => answer),
    )
    await waitUntilBlocked('', 10)
    return { answers }
  })
  const created = await Promise.all(responses.answers)
  expect(created.map(({ status }) => status)).toEqual(Array(10).fill(201))
  const numbers = created.map(({ body }) => (body as Incident).number).sort((a, b) => a - b)
  expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
})

// One more email than fits once each of them is replaced by a longer label.
const GROWS = (maxLength: number) => 'a@b.co '.repeat(Math.ceil(maxLength / 17) + 1)
// Written as text, so that it is only removed by scrubbing.
const VANISHES = '\\u001b[0m'
// U+2800 is drawn as a blank, but it is no white space, so trimming leaves it.
const LEAVES_A_BLANK = `${VANISHES}\u2800`

const BAD_TITLES = [
  undefined,
  null,
  7,
  '',
  ' \t ',
  '\u200b',
  'x'.repeat(201),
  'planted\ntitle',
  'planted\0',
  GROWS(200),
  VANISHES,
  LEAVES_A_BLANK,
]

test('refuses invalid input', async () => {
  const workspace = await addWorkspace()
  const { id, engineer, service } = workspace
  const incident = await create(workspace)
  const before = await stateOf(id)

  const refused = async (method: Method, path: string, body: object, field: string) => {
    const response = await send(method, path, engineer.cookie, body)
    expect(response.status, JSON.stringify(body)).toBe(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
    expect(response.text).not.toContain('planted')
  }
  const refusedNew = (changes: object, field: string) =>
    refused('post', 'incidents', incidentIn(service, changes), field)

  for (const title of BAD_TITLES) {
    await refusedNew({ title }, 'title')
    if (title !== undefined) await refused('patch', `incidents/${incident.id}`, { title }, 'title')
  }
  for (const severity of [undefined, null, 'planted', 'SEV1', ['sev1']]) {
    await refusedNew({ severity }, 'severity')
    if (severity !== undefined) await refused('patch', `incidents/${incident.id}`, { severity }, 'severity')
  }
  for (const status of [null, 'planted', ['open']]) {
    await refused('patch', `incidents/${incident.id}`, { status }, 'status')
  }
  for (const time of [undefined, null, 7, 'planted', '2026-12-28T10:00:00', '2026-02-30T10:00:00Z']) {
    await refusedNew({ from: time }, 'from')
    await refusedNew({ to: time }, 'to')
  }
  const now = Date.now()
  const soon = { from: new Date(now - 60_000).toISOString(), to: new Date(now + 10 * 60_000).toISOString() }
  for (const window of [
    { to: '2026-12-28T10:00:00Z' },
    { to: '2026-12-28T09:00:00Z' },
    { to: '2026-12-28T16:00:00.001Z' },
    soon,
  ]) {
    await refusedNew(window, 'to')
  }
  for (const environmentId of [undefined, null, 7]) await refusedNew({ environmentId }, 'environmentId')
  const long = 'x'.repeat(4001)
  for (const body of [undefined, null, 7, '', ' \n ', long, 'planted\0', GROWS(4000), VANISHES, LEAVES_A_BLANK]) {
    await refused('post', `incidents/${incident.id}/comments`, { body }, 'body')
  }

  for (const [method, path, body] of [
    ['post', 'incidents', incidentIn(service, { planted: 1 })],
    ['patch', `incidents/${incident.id}`, {}],
    ['patch', `incidents/${incident.id}`, { from: '2026-12-28T10:00:00Z' }],
    ['patch', `incidents/${incident.id}`, { severity: 'sev1', planted: 1 }],
    ['post', `incidents/${incident.id}/comments`, { body: 'x', planted: 1 }],
  ] as const) {
    const response = await send(method, path, engineer.cookie, body).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request' } })
    expect(response.text).not.toContain('planted')
  }
  expect(await stateOf(id)).toEqual(before)
})

test('accepts the longest title, comment and window', async () => {
  const workspace = await addWorkspace()
  const incident = await create(workspace, { title: '😀'.repeat(200), to: '2026-12-28T16:00:00Z' })
  expect(incident.title).toBe('😀'.repeat(200))
  const body = '😀'.repeat(4000)
  const comment = await send('post', `incidents/${incident.id}/comments`, workspace.engineer.cookie, { body }).expect(201)
  expect(comment.body).toEqual({
    id: expect.any(String) as string,
    body,
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
  })
})

test('scrubs a secret from a title and a comment', async () => {
  const workspace = await addWorkspace()
  const { id, engineer, service } = workspace
  const target = await create(workspace)
  const output = captureOutput()
  const answers: string[] = []
  const statuses: number[] = []
  const expected: number[] = []
  for (const { text } of PLANTED_IN_WRITTEN) {
    // A control character or half of a pair is refused. Of the rest, only a comment may have line breaks.
    const refused = /[\0\ud800]/.test(text)
    const title = text.replaceAll('\n', ' ')
    // Together, because one by one they take too long next to the other test files.
    for (const response of await Promise.all([
      send('post', 'incidents', engineer.cookie, incidentIn(service, { title })),
      send('patch', `incidents/${target.id}`, engineer.cookie, { title }),
      send('post', `incidents/${target.id}/comments`, engineer.cookie, { body: text }),
    ])) {
      statuses.push(response.status)
      answers.push(response.text)
    }
    expected.push(...(refused ? [400, 400, 400] : [201, 200, 201]))
  }
  for (const path of ['incidents?limit=100', `incidents/${target.id}/timeline?limit=100`]) {
    answers.push((await send('get', path, engineer.cookie).expect(200)).text)
  }
  const logged = output.text()
  vi.restoreAllMocks()

  expect(statuses).toEqual(expected)
  const state = await stateOf(id)
  const accepted = expected.filter((status) => status === 200).length
  expect(state.comments).toHaveLength(accepted)
  expect(state.incidents).toHaveLength(accepted + 1)
  const places = { answers: answers.join('\n'), logged, stored: JSON.stringify(state) }
  for (const [place, content] of Object.entries(places)) {
    for (const { name, secret } of PLANTED_IN_WRITTEN) expect(content.includes(secret), `${name} in ${place}`).toBe(false)
  }
})

test('keeps the words after a query, and still removes a password', async () => {
  const workspace = await addWorkspace()
  const { engineer } = workspace
  const text = 'Ran UPDATE settings SET pool = 100 on production. Root cause: pool too small. Ada owns the follow-up.'
  const incident = await create(workspace, { title: text })
  expect(incident.title).toBe(text)
  const comment = async (body: string) =>
    (await send('post', `incidents/${incident.id}/comments`, engineer.cookie, { body }).expect(201)).body as object
  expect(await comment(text)).toMatchObject({ body: text })

  const [secret, scrubbed] = [`${text} password=hunter2`, `${text} password=[redacted:secret]`]
  expect((await change(workspace, incident, { title: secret }).expect(200)).body).toMatchObject({ title: scrubbed })
  expect(await comment(secret)).toMatchObject({ body: scrubbed })
  expect(JSON.stringify(await stateOf(workspace.id))).not.toContain('hunter2')
})

const STATUSES = ['open', 'investigating', 'resolved', 'closed']
const ALLOWED = [
  'open to investigating',
  'open to resolved',
  'investigating to resolved',
  'resolved to open',
  'resolved to closed',
  'closed to open',
]

test('follows the allowed status changes only', async () => {
  const workspace = await addWorkspace()
  const incident = await create(workspace)
  const allowed: string[] = []
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      await setStatus(incident, from)
      const before = await stateOf(workspace.id)
      const response = await change(workspace, incident, { status: to })
      if (from === to) {
        expect(response.status).toBe(200)
        expect(response.body).toEqual({ ...incident, status: to })
        expect(await stateOf(workspace.id)).toEqual(before)
      } else if (response.status === 200) {
        allowed.push(`${from} to ${to}`)
        expect(response.body).toEqual({ ...incident, status: to })
        expect(await find(workspace, incident)).toEqual({ ...incident, status: to, investigations: [] })
        expect((await changesOf(incident)).at(-1)).toEqual(['incident.status_changed', { from, to }])
      } else {
        expect(response.status).toBe(409)
        expect(response.body).toEqual(errorBody('invalid_transition'))
        expect(await stateOf(workspace.id)).toEqual(before)
      }
    }
  }
  expect(allowed).toEqual(ALLOWED)
  expect(await changesOf(incident)).toHaveLength(ALLOWED.length)
})

test('records only the fields that really changed', async () => {
  const workspace = await addWorkspace()
  const incident = await create(workspace)
  const before = await stateOf(workspace.id)
  const { title, severity } = incident
  expect((await change(workspace, incident, { title: ` ${title}`, severity }).expect(200)).body).toEqual(incident)
  expect(await stateOf(workspace.id)).toEqual(before)

  await change(workspace, incident, { title, severity: 'sev1', status: 'open' }).expect(200)
  await change(workspace, incident, { title: 'planted title', severity: 'sev1' }).expect(200)
  const both = await change(workspace, incident, { status: 'resolved', severity: 'sev3', title }).expect(200)
  expect(both.body).toEqual({ ...incident, status: 'resolved', severity: 'sev3' })
  expect(await changesOf(incident)).toEqual([
    ['incident.updated', { fields: ['severity'], severity: { from: 'sev2', to: 'sev1' } }],
    ['incident.updated', { fields: ['title'] }],
    ['incident.updated', { fields: ['title', 'severity'], severity: { from: 'sev1', to: 'sev3' } }],
    ['incident.status_changed', { from: 'open', to: 'resolved' }],
  ])

  // All or nothing.
  const after = await stateOf(workspace.id)
  const refused = await change(workspace, incident, { status: 'investigating', severity: 'sev4' }).expect(409)
  expect(refused.body).toEqual(errorBody('invalid_transition'))
  expect(await stateOf(workspace.id)).toEqual(after)
})

test('a closed incident takes a comment but no other change', async () => {
  const workspace = await addWorkspace()
  const incident = await create(workspace)
  await setStatus(incident, 'closed')
  const before = await stateOf(workspace.id)

  // Its own status changes nothing, alone or with the values that it already has.
  const { title, severity } = incident
  for (const body of [{ status: 'closed' }, { status: 'closed', title, severity }]) {
    expect((await change(workspace, incident, body).expect(200)).body).toEqual({ ...incident, status: 'closed' })
  }
  // Without a status, also with the values that it already has.
  for (const body of [
    { title: 'New title' },
    { severity: 'sev1' },
    { severity },
    { status: 'closed', title: 'New title', severity },
    { status: 'closed', severity: 'sev1' },
  ]) {
    expect((await change(workspace, incident, body).expect(409)).body).toEqual(errorBody('incident_closed'))
  }
  const refused = await change(workspace, incident, { status: 'resolved', severity: 'sev1' }).expect(409)
  expect(refused.body).toEqual(errorBody('invalid_transition'))
  expect(await stateOf(workspace.id)).toEqual(before)

  await send('post', `incidents/${incident.id}/comments`, workspace.engineer.cookie, { body: 'Seen again' }).expect(201)
  const reopened = await change(workspace, incident, { status: 'open', severity: 'sev1' }).expect(200)
  expect(reopened.body).toEqual({ ...incident, status: 'open', severity: 'sev1' })
  expect(await changesOf(incident)).toEqual([
    ['incident.commented', {}],
    ['incident.updated', { fields: ['severity'], severity: { from: 'sev2', to: 'sev1' } }],
    ['incident.status_changed', { from: 'closed', to: 'open' }],
  ])
})

test.each([
  // A closed incident can be opened again, but an open one cannot be closed.
  { order: ['closed', 'open'], statuses: [200, 200], chain: ['resolved', 'closed', 'open'] },
  { order: ['open', 'closed'], statuses: [200, 409], chain: ['resolved', 'open'] },
])('two status changes at the same moment, $order.0 first', async ({ order, statuses, chain }) => {
  const workspace = await addWorkspace()
  const incident = await create(workspace)
  await setStatus(incident, 'resolved')
  const { answers } = await holding('select from incidents where id = $1 for no key update', incident.id, async () => {
    const waiting = []
    for (const [index, status] of order.entries()) {
      waiting.push(change(workspace, incident, { status }).then((answer) => answer))
      // One after the other, because the lock is given in the order of asking.
      await waitUntilBlocked('', index + 1)
    }
    return { answers: waiting }
  })
  const responses = await Promise.all(answers)
  expect(responses.map(({ status }) => status)).toEqual(statuses)
  expect((await find(workspace, incident)).status).toBe(chain.at(-1))
  expect(await changesOf(incident)).toEqual(
    chain.slice(1).map((to, index) => ['incident.status_changed', { from: chain[index], to }]),
  )
})

test('lists by page, status and service', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const { admin, engineer, service } = workspace
  const search = await addService(http, admin, 'search')
  const created: Incident[] = []
  for (const place of [service, search, service, service, search]) {
    created.push(await create(workspace, { environmentId: place.environments[0]!.id }))
  }
  await create(other)
  for (const index of [0, 2, 4]) {
    created[index] = (await change(workspace, created[index]!, { status: 'resolved' }).expect(200)).body as Incident
  }
  const newest = created.toReversed()

  const list = async (query: string) =>
    (await send('get', `incidents${query}`, engineer.cookie).expect(200)).body as {
      incidents: Incident[]
      nextCursor: string | null
    }
  const pages = [await list('?limit=2')]
  while (pages.at(-1)!.nextCursor) pages.push(await list(`?limit=2&cursor=${pages.at(-1)!.nextCursor}`))
  expect(pages.map(({ incidents }) => incidents)).toEqual([newest.slice(0, 2), newest.slice(2, 4), newest.slice(4)])

  expect((await list('?status=resolved')).incidents).toEqual(newest.filter(({ status }) => status === 'resolved'))
  expect((await list(`?serviceId=${search.id}`)).incidents).toEqual([newest[0], newest[3]])
  const both = `?status=resolved&serviceId=${service.id.toUpperCase()}&limit=1`
  const first = await list(both)
  expect(first.incidents).toEqual([newest[2]])
  expect(await list(`${both}&cursor=${first.nextCursor}`)).toEqual({ incidents: [newest[4]], nextCursor: null })
  for (const id of [other.service.id, randomUUID()]) {
    expect(await list(`?serviceId=${id}`)).toEqual({ incidents: [], nextCursor: null })
  }

  for (const [query, field] of [
    ['status=planted', 'status'],
    ['status=open&status=closed', 'status'],
    [`serviceId=${service.id}&serviceId=${search.id}`, 'serviceId'],
    ['limit=0', 'limit'],
  ] as const) {
    const response = await send('get', `incidents?${query}`, engineer.cookie).expect(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
    expect(response.text).not.toContain('planted')
  }
  await send('get', 'incidents?serviceId=not-an-id', engineer.cookie).expect(404)
})

test('another organization’s incident does not exist', async () => {
  const [workspace, other] = [await addWorkspace(), await addWorkspace()]
  const { engineer, service } = workspace
  const foreign = await create(other)
  const before = [await stateOf(workspace.id), await stateOf(other.id)]

  const responses = []
  for (const id of [foreign.id, randomUUID(), 'not-an-id']) {
    responses.push(
      await send('get', `incidents/${id}`, engineer.cookie),
      await send('patch', `incidents/${id}`, engineer.cookie, { status: 'resolved' }),
      await send('get', `incidents/${id}/timeline`, engineer.cookie),
      await send('post', `incidents/${id}/comments`, engineer.cookie, { body: 'x' }),
    )
  }
  for (const environmentId of [other.service.environments[0]!.id, randomUUID(), 'not-an-id']) {
    responses.push(await send('post', 'incidents', engineer.cookie, incidentIn(service, { environmentId })))
  }
  for (const response of responses) {
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
  }
  expect([await stateOf(workspace.id), await stateOf(other.id)]).toEqual(before)
})
