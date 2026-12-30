import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'
import { addResult, addWorkspace, create, type Incident, join, type Member, send, start } from './workspace.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

interface Timeline {
  entries: {
    id: string
    action: string
    createdAt: string
    actor: { type: string; name: string | null }
    targetId: string
    details: Record<string, unknown>
    comment?: string
  }[]
  nextCursor: string | null
}

async function timelineOf({ id }: Incident, { cookie }: Member, query = ''): Promise<Timeline> {
  return (await send(http, 'get', `incidents/${id}/timeline${query}`, cookie).expect(200)).body as Timeline
}

async function comment({ id }: Incident, { cookie }: Member, body: string): Promise<string> {
  const response = await send(http, 'post', `incidents/${id}/comments`, cookie, { body }).expect(201)
  return (response.body as { id: string }).id
}

test('the timeline shows who did what', async () => {
  const workspace = await addWorkspace(http)
  const { id, admin, engineer } = workspace
  const viewer = await join(http, id, 'viewer')
  const incident = await create(http, workspace)
  const change = (body: object) => send(http, 'patch', `incidents/${incident.id}`, engineer.cookie, body).expect(200)
  const commentId = await comment(incident, admin, 'Pool is full.\r\n\tRaised it to 40.')
  await change({ severity: 'sev1' })
  await change({ status: 'resolved' })
  await change({ status: 'closed' })
  // Another incident has a timeline of its own.
  await comment(await create(http, workspace), engineer, 'Elsewhere')

  const { entries, nextCursor } = await timelineOf(incident, viewer)
  const byEngineer = { type: 'user', name: engineer.name }
  expect(entries).toEqual(
    [
      { action: 'incident.status_changed', actor: byEngineer, details: { from: 'resolved', to: 'closed' } },
      { action: 'incident.status_changed', actor: byEngineer, details: { from: 'open', to: 'resolved' } },
      {
        action: 'incident.updated',
        actor: byEngineer,
        details: { fields: ['severity'], severity: { from: 'sev2', to: 'sev1' } },
      },
      {
        action: 'incident.commented',
        actor: { type: 'user', name: admin.name },
        targetId: commentId,
        details: {},
        comment: 'Pool is full.\n\tRaised it to 40.',
      },
      { action: 'incident.created', actor: byEngineer, details: { number: 1, severity: 'sev2' } },
    ].map((entry) => ({
      id: expect.any(String) as string,
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/) as string,
      targetId: incident.id,
      ...entry,
    })),
  )
  expect(nextCursor).toBeNull()
  expect(JSON.stringify(entries)).not.toContain('@')

  const pages = [await timelineOf(incident, viewer, '?limit=2')]
  while (pages.at(-1)!.nextCursor) {
    pages.push(await timelineOf(incident, viewer, `?limit=2&cursor=${pages.at(-1)!.nextCursor}`))
  }
  expect(pages.map((page) => page.entries)).toEqual([entries.slice(0, 2), entries.slice(2, 4), entries.slice(4)])
})

test('the timeline shows investigations and reviews', async () => {
  const workspace = await addWorkspace(http)
  const { id, engineer } = workspace
  const incident = await create(http, workspace)
  const started = (await start(http, engineer, incident.id, 'key').expect(201)).body as { id: string }
  const { id: investigationId, hypotheses } = await addResult(id, incident.id)
  // As the worker does when an investigation ends.
  await queryAsAdmin(
    `insert into audit_events (organization_id, actor_type, action, target_id, incident_id, details)
     values ($1, 'system', 'investigation.finished', $2, $3, '{"status": "completed"}')`,
    [id, investigationId, incident.id],
  )
  const body = { decision: 'rejected', note: 'planted note' }
  await send(http, 'post', `hypotheses/${hypotheses[0]}/reviews`, engineer.cookie, body).expect(201)

  const { entries } = await timelineOf(incident, engineer)
  const byEngineer = { type: 'user', name: engineer.name }
  expect(entries.map(({ action, actor, targetId, details }) => ({ action, actor, targetId, details }))).toEqual([
    {
      action: 'hypothesis.reviewed',
      actor: byEngineer,
      targetId: hypotheses[0],
      details: { decision: 'rejected', investigationId },
    },
    {
      action: 'investigation.finished',
      actor: { type: 'system', name: null },
      targetId: investigationId,
      details: { status: 'completed' },
    },
    {
      action: 'incident.status_changed',
      actor: byEngineer,
      targetId: incident.id,
      details: { from: 'open', to: 'investigating' },
    },
    { action: 'investigation.started', actor: byEngineer, targetId: started.id, details: {} },
    {
      action: 'incident.created',
      actor: byEngineer,
      targetId: incident.id,
      details: { number: 1, severity: 'sev2' },
    },
  ])
  expect(JSON.stringify(entries)).not.toContain('planted')
})

test('a commenter who left keeps the name', async () => {
  const workspace = await addWorkspace(http)
  const { id, admin } = workspace
  const leaving = await join(http, id, 'engineer')
  const incident = await create(http, workspace)
  await comment(incident, leaving, 'Handing over')
  const [member] = await queryAsAdmin<{ id: string }>(
    'select id from organization_members where organization_id = $1 and user_id = $2',
    [id, leaving.id],
  )
  await send(http, 'delete', `members/${member!.id}`, admin.cookie).expect(204)

  const { entries } = await timelineOf(incident, admin)
  expect(entries[0]).toMatchObject({
    action: 'incident.commented',
    actor: { type: 'user', name: leaving.name },
    comment: 'Handing over',
  })
})
