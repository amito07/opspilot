import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { PLANTED_IN_WRITTEN } from '../redaction/planted-secrets.js'
import { captureOutput, type Http, queryAsAdmin, startApp } from '../test-app.js'
import { addResult, addWorkspace, create, errorBody, join, type Member, type Result, send } from './workspace.js'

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

interface Review {
  id: string
  decision: string
  note: string | null
  reviewer: { name: string | null }
  createdAt: string
}

/** A workspace with a finished investigation. */
async function addReviewable() {
  const workspace = await addWorkspace(http)
  const incident = await create(http, workspace)
  return { ...workspace, incident, result: await addResult(workspace.id, incident.id) }
}

function review({ cookie }: Member, { hypotheses }: Result, body: object) {
  return send(http, 'post', `hypotheses/${hypotheses[0]}/reviews`, cookie, body)
}

/** The reviews of each hypothesis, as the report shows them. */
async function reviewsIn({ id }: Result, { cookie }: Member) {
  const response = await send(http, 'get', `investigations/${id}/report`, cookie).expect(200)
  expect(response.text).not.toContain('@')
  return (response.body as { hypotheses: { reviews: Review[] }[] }).hypotheses.map(({ reviews }) => reviews)
}

/** The rows, and the entries that tell about them. */
async function stored(organizationId: string) {
  const reviews = await queryAsAdmin('select * from hypothesis_reviews where organization_id = $1 order by id', [
    organizationId,
  ])
  const entries = await queryAsAdmin(
    `select actor_id, target_id, incident_id, details from audit_events
     where organization_id = $1 and action = 'hypothesis.reviewed' order by id`,
    [organizationId],
  )
  return { reviews, entries }
}

test('an engineer reviews a hypothesis', async () => {
  const { id, engineer, incident, result } = await addReviewable()
  const viewer = await join(http, id, 'viewer')
  // A review after the incident is normal.
  await queryAsAdmin(`update incidents set status = 'closed' where id = $1`, [incident.id])

  const added: Review[] = []
  for (const body of [
    { decision: 'accepted' },
    { decision: 'rejected', note: ' The pool was\r\n\tnot full ' },
    { decision: 'confirmed', note: '😀'.repeat(2000) },
    // As the API returns a review without a note.
    { decision: 'accepted', note: null },
  ]) {
    added.push((await review(engineer, result, body).expect(201)).body as Review)
  }
  const decisions = ['accepted', 'rejected', 'confirmed', 'accepted']
  const notes = [null, 'The pool was\n\tnot full', '😀'.repeat(2000), null]
  expect(added).toEqual(
    decisions.map((decision, index) => ({
      id: expect.any(String) as string,
      decision,
      note: notes[index],
      reviewer: { name: engineer.name },
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
    })),
  )
  expect(await reviewsIn(result, viewer)).toEqual([added.toReversed(), []])
  const before = await stored(id)
  expect(before.entries).toEqual(
    decisions.map((decision) => ({
      actor_id: engineer.id,
      target_id: result.hypotheses[0],
      incident_id: incident.id,
      details: { decision, investigationId: result.id },
    })),
  )

  expect((await review(viewer, result, { decision: 'accepted' }).expect(403)).body).toEqual(errorBody('forbidden'))
  // One more email than fits once each of them is replaced by a longer label.
  const grows = 'a@b.co '.repeat(Math.ceil(2000 / 17) + 1)
  // Written as text, so that it is only removed by scrubbing.
  const vanishes = '\\u001b[0m'
  for (const [field, body] of [
    ['decision', {}],
    ['decision', { decision: 'planted' }],
    ['decision', { decision: ['accepted'] }],
    ...[7, '', ' \n ', 'planted\0', 'x'.repeat(2001), grows, vanishes, `${vanishes}\u2800`].map(
      (note) => ['note', { decision: 'accepted', note }] as const,
    ),
  ] as const) {
    const response = await review(engineer, result, body)
    expect(response.status, JSON.stringify(body)).toBe(400)
    expect(response.body).toMatchObject({ error: { code: 'invalid_request', details: { field } } })
    expect(response.text).not.toContain('planted')
  }
  await review(engineer, result, { decision: 'accepted', planted: 1 }).expect(400)
  expect(await stored(id)).toEqual(before)
})

test('a reviewer who left keeps the name', async () => {
  const { id, admin, result } = await addReviewable()
  const leaving = await join(http, id, 'engineer')
  await review(leaving, result, { decision: 'accepted' }).expect(201)
  const [member] = await queryAsAdmin<{ id: string }>(
    'select id from organization_members where organization_id = $1 and user_id = $2',
    [id, leaving.id],
  )
  await send(http, 'delete', `members/${member!.id}`, admin.cookie).expect(204)
  expect(await reviewsIn(result, admin)).toMatchObject([[{ reviewer: { name: leaving.name } }], []])
})

test('keeps the words after a query in a note, and still removes a password', async () => {
  const { id, engineer, result } = await addReviewable()
  const text = 'Ran UPDATE settings SET pool = 100 on production. Root cause: pool too small. Ada owns the follow-up.'
  for (const [note, expected] of [
    [text, text],
    [`${text} password=hunter2`, `${text} password=[redacted:secret]`],
  ] as const) {
    const response = await review(engineer, result, { decision: 'accepted', note }).expect(201)
    expect(response.body).toMatchObject({ note: expected })
  }
  expect(JSON.stringify(await stored(id))).not.toContain('hunter2')
})

test('scrubs a secret from a review note', async () => {
  const { id, engineer, result, incident } = await addReviewable()
  const output = captureOutput()
  const answers: string[] = []
  const statuses: number[] = []
  // A control character or half of a pair is refused.
  const expected = PLANTED_IN_WRITTEN.map(({ text }) => (/[\0\ud800]/.test(text) ? 400 : 201))
  // Ten at a time, because one by one they take too long next to the other test files.
  for (let start = 0; start < PLANTED_IN_WRITTEN.length; start += 10) {
    const batch = PLANTED_IN_WRITTEN.slice(start, start + 10)
    for (const { status, text } of await Promise.all(
      batch.map((secret) => review(engineer, result, { decision: 'rejected', note: secret.text })),
    )) {
      statuses.push(status)
      answers.push(text)
    }
  }
  for (const path of [`investigations/${result.id}/report`, `incidents/${incident.id}/timeline?limit=100`]) {
    answers.push((await send(http, 'get', path, engineer.cookie).expect(200)).text)
  }
  const logged = output.text()
  vi.restoreAllMocks()

  expect(statuses).toEqual(expected)
  const state = await stored(id)
  expect(state.reviews).toHaveLength(expected.filter((status) => status === 201).length)
  const places = { answers: answers.join('\n'), logged, stored: JSON.stringify(state) }
  for (const [place, content] of Object.entries(places)) {
    for (const { name, secret } of PLANTED_IN_WRITTEN) expect(content.includes(secret), `${name} in ${place}`).toBe(false)
  }
})
