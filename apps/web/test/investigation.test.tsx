import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import InvestigationPage from '@/app/(signed-in)/incidents/[id]/investigations/[investigationId]/page'
import IncidentPage from '@/app/(signed-in)/incidents/[id]/page'
import { describeFailure } from '@/lib/investigations'
import type { IncidentDetail, Investigation, Role, Steps } from '@/lib/types'
import { broken, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { detail, INCIDENT_ID, investigation, INVESTIGATION_ID, report, step } from './incident-data'
import { renderPage } from './page'
import { router } from './router'

const INCIDENT = `/v1/incidents/${INCIDENT_ID}`
const PATH = `/v1/investigations/${INVESTIGATION_ID}`
const REPORT = report({ summary: 'The pool was empty' })

/** The investigation's page. What it shows can be changed through the returned object. */
function open(changes: Partial<Investigation> = {}, steps: Steps['steps'] = [], role: Role = 'engineer', routes: Record<string, Handler> = {}) {
  router.setParams({ id: INCIDENT_ID, investigationId: INVESTIGATION_ID })
  const shown: { investigation: Investigation; steps: Steps } = { investigation: investigation(changes), steps: { attempt: steps.length ? 1 : null, steps } }
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    [`GET ${INCIDENT}`]: () => json(detail({ investigations: [shown.investigation] })),
    [`GET ${PATH}`]: () => json(shown.investigation),
    [`GET ${PATH}/steps`]: () => json(shown.steps),
    [`GET ${PATH}/report`]: () => json(REPORT),
    ...routes,
  })
  renderPage(<InvestigationPage />)
  return { ...api, shown }
}

function openIncident(changes: Partial<IncidentDetail>, start: Handler, role: Role = 'engineer') {
  router.go(`/incidents/${INCIDENT_ID}`)
  router.setParams({ id: INCIDENT_ID })
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    [`GET ${INCIDENT}`]: () => json(detail(changes)),
    [`GET ${INCIDENT}/timeline`]: () => json({ entries: [], nextCursor: null }),
    [`POST ${INCIDENT}/investigations`]: start,
  })
  return { ...api, ...renderPage(<IncidentPage />) }
}

const START = `${INCIDENT}/investigations`
const startButton = () => screen.findByRole('button', { name: /^Investigate/ })
const keys = (api: ReturnType<typeof fakeApi>) => api.sent('POST', START).map(({ headers }) => headers.get('Idempotency-Key'))

test('two quick clicks start one investigation and open it', async () => {
  const api = openIncident({}, () => json(investigation({ status: 'queued' }), 201))
  const button = await startButton()
  fireEvent.click(button)
  fireEvent.click(button)
  await waitFor(() => expect(router.path).toBe(`/incidents/${INCIDENT_ID}/investigations/${INVESTIGATION_ID}`))
  expect(api.sent('POST', START)).toMatchObject([{ body: {} }])
  expect(keys(api)[0]).toMatch(/^[0-9a-f]{32}$/)
})

test('after a lost answer, the same key is sent again, and a later start has a new one', async () => {
  const api = openIncident({}, broken)
  await userEvent.click(await startButton())
  // Sending it again is safe, so there is nothing to check first.
  await screen.findByText('OpsPilot does not answer. Try again in a moment.')
  api.routes[`POST ${START}`] = () => json(investigation(), 200)
  await userEvent.click(await startButton())
  await waitFor(() => expect(router.path).toContain('/investigations/'))
  expect(keys(api)[0]).toBe(keys(api)[1])
  api.unmount()
  const later = openIncident({}, () => json(investigation(), 201))
  await userEvent.click(await startButton())
  await waitFor(() => expect(later.sent('POST', START)).toHaveLength(1))
  expect(keys(later)[0]).not.toBe(keys(api)[0])
})

test('shows that somebody else has closed the incident', async () => {
  const api = openIncident({}, () => {
    api.routes[`GET ${INCIDENT}`] = () => json(detail({ status: 'closed' }))
    return refuse(409, 'incident_closed', 'The incident is closed')
  })
  await userEvent.click(await startButton())
  await screen.findByText('Somebody else has changed this incident. This is how it is now.')
  await screen.findByText(/The incident is closed/)
  expect(screen.queryByRole('button', { name: /^Investigate/ })).toBeNull()
})

test('tells what it waits for, and then each step', async () => {
  const { shown } = open({ status: 'queued' })
  await screen.findByText(/Waiting for the AI engine/)
  shown.investigation = investigation({ status: 'running' })
  shown.steps = {
    attempt: 1,
    steps: [
      step('first_look', { tool: 'search_logs', service: 'shop', evidenceCount: 2 }),
      step('first_look', { position: 2, tool: 'list_metrics', service: 'stock', evidenceCount: 0 }),
      step('plan', { position: 3 }),
      step('tool', { position: 4, status: 'failed' }),
      step('tool', { position: 5, tool: 'get_deployment_history', service: 'shop', evidenceCount: 1 }),
      step('dreaming', { position: 6 }),
      step('tool', { position: 7, tool: 'ask_oracle', service: 'shop', evidenceCount: 0 }),
      step('challenge', { position: 8, status: 'skipped' }),
    ],
  }
  await screen.findByText('Searched the logs of shop: 2 findings', undefined, { timeout: 3000 })
  const status = screen.getByText(/The AI engine is working on it/).closest('[role=status]')!
  expect(status.textContent).not.toContain('Searched')
  for (const text of [
    'Compared the metrics of stock: nothing new',
    'Chose what to check next',
    'Asked for a check that does not exist',
    'Looked for deployments of shop: 1 finding',
    'dreaming',
    'ask_oracle of shop: nothing new',
    'Skipped: looked for what could disprove the explanations',
  ])
    expect(screen.getByText(text), text).toBeTruthy()
})

test('explains an attempt that failed and is tried again', async () => {
  open({ status: 'queued', errorCode: 'llm_unavailable' }, [step('plan', { status: 'failed' })])
  await screen.findByText(/Attempt 1 failed: The AI model could not be reached\..*tried again by itself/)
})

test.each([
  'llm_not_configured',
  'llm_unavailable',
  'llm_model_missing',
  'llm_error',
  'invalid_model_output',
  'timeout',
  'worker_lost',
  'internal_error',
])('explains the failure %s', async (errorCode) => {
  open({ status: 'failed', errorCode })
  await screen.findByText(new RegExp(describeFailure(errorCode).slice(0, 25)))
  expect(describeFailure(errorCode)).not.toContain('unknown')
  expect(describeFailure(errorCode)).not.toContain(errorCode)
})

test('an unknown failure shows its code', () => {
  expect(describeFailure('exploded')).toBe('It failed for an unknown reason (exploded).')
  expect(describeFailure(null)).toBe('It failed for an unknown reason.')
})

test('cancels after asking', async () => {
  const api = open({}, [], 'engineer', {
    [`POST ${PATH}/cancel`]: () => json((api.shown.investigation = investigation({ status: 'cancelled' }))),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel the investigation' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(/Nothing of it is saved/)).toBeTruthy()
  expect(api.sent('POST', `${PATH}/cancel`)).toEqual([])
  await userEvent.click(dialog.getByRole('button', { name: 'Stop it' }))
  await screen.findByText('Cancelled')
  // The button that had the focus is gone.
  await waitFor(() => expect(document.activeElement?.textContent).toBe('Cancelled'))
  expect(screen.queryByRole('button', { name: 'Cancel the investigation' })).toBeNull()
})

test('shows the result if it finished before it could be cancelled', async () => {
  const api = open({}, [], 'engineer', {
    [`POST ${PATH}/cancel`]: () => {
      api.shown.investigation = investigation({ status: 'completed' })
      return refuse(409, 'investigation_finished')
    },
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel the investigation' }))
  await userEvent.click(screen.getByRole('button', { name: 'Stop it' }))
  await screen.findByText('It had already finished.')
  await screen.findByText('The pool was empty')
})

test('a broken connection keeps the steps and says that they are old', async () => {
  const api = open({}, [step('plan')])
  await screen.findByText('Chose what to check next')
  const good = api.routes[`GET ${PATH}`]!
  api.routes[`GET ${PATH}`] = broken
  await screen.findByText('Not up to date. Trying again…', undefined, { timeout: 3000 })
  expect(screen.getByText('Chose what to check next')).toBeTruthy()
  api.routes[`GET ${PATH}`] = good
  await waitFor(() => expect(screen.queryByText('Not up to date. Trying again…')).toBeNull(), { timeout: 3000 })
})

test('a viewer watches, and cannot cancel', async () => {
  open({}, [], 'viewer')
  await screen.findByText(/The AI engine is working on it/)
  expect(screen.queryByRole('button', { name: 'Cancel the investigation' })).toBeNull()
})

test('an investigation of another incident does not exist here', async () => {
  open({ incidentId: '01900000-0000-7000-8000-000000000099', status: 'completed' })
  await screen.findByText('This does not exist, or not in this organization.')
  expect(screen.queryByText('The pool was empty')).toBeNull()
})

test('a second attempt replaces the steps of the first', async () => {
  const { shown } = open({}, [step('plan')])
  await screen.findByText('Chose what to check next')
  shown.steps = { attempt: 2, steps: [step('first_look', { tool: 'search_logs', service: 'shop', evidenceCount: 2 })] }
  await screen.findByText('Searched the logs of shop: 2 findings', undefined, { timeout: 3000 })
  expect(screen.queryByText('Chose what to check next')).toBeNull()
})
