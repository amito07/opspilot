import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import InvestigationPage from '@/app/(signed-in)/incidents/[id]/investigations/[investigationId]/page'
import type { Investigation, Report } from '@/lib/types'
import { broken, fakeApi, type Handler, json, me } from './fake-api'
import { detail, evidence, hypothesis, INCIDENT_ID, investigation, INVESTIGATION_ID, report } from './incident-data'
import { renderPage } from './page'
import { router } from './router'

const PATH = `/v1/investigations/${INVESTIGATION_ID}`

function open(shown: Partial<Report>, changes: Partial<Investigation> = {}, routes: Record<string, Handler> = {}) {
  router.setParams({ id: INCIDENT_ID, investigationId: INVESTIGATION_ID })
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me('viewer')),
    [`GET /v1/incidents/${INCIDENT_ID}`]: () => json(detail()),
    [`GET ${PATH}`]: () => json(investigation({ status: 'completed', ...changes })),
    [`GET ${PATH}/steps`]: () => json({ attempt: 1, steps: [] }),
    [`GET ${PATH}/report`]: () => json(report(shown)),
    ...routes,
  })
  renderPage(<InvestigationPage />)
  return api
}

const DETAILS = {
  id: 'evidence-E3',
  label: 'E3',
  source: 'logs',
  summary: 'Summary of E3',
  excerpt: 'pool empty after 30 s',
  query: {
    source: 'logs',
    service: 'shop',
    pattern: 'pool empty after # s',
    severities: ['ERROR'],
    window: { from: '2027-01-01T10:00:00Z', to: '2027-01-01T10:30:00Z' },
    planted: { deep: 'unknown-key' },
  },
  recordCount: 3,
  sourceIds: ['1'],
}

test('shows the report from the warning to the evidence', async () => {
  open({
    hypotheses: [
      hypothesis({ strength: 'strong', supports: ['E1', 'E2'], contradicts: ['E3'] }),
      hypothesis({ id: 'h2', statement: 'The network is slow', strength: 'weak', supports: ['E2'] }),
    ],
    evidence: [evidence('E1'), evidence('E2'), evidence('E3', { recordCount: 1 })],
    timeline: [{ at: '2027-01-01T10:05:00Z', evidence: 'E1', text: 'It began' }],
    nextSteps: ['Make the pool larger'],
    dataGaps: ['Traces are not collected'],
  })
  await screen.findByText(/Written by qwen3\.5:4b, an AI model\. It can be wrong/)
  const text = document.body.textContent
  const order = [
    'It can be wrong',
    'The pool ran out of connections',
    'The pool is too small',
    'The network is slow',
    'It began',
    'Make the pool larger',
    'Traces are not collected',
  ]
  const places = order.map((item) => text.indexOf(item))
  expect(places).toEqual([...places].sort((a, b) => a - b))
  expect(places).not.toContain(-1)

  const first = within(screen.getByRole('article', { name: 'The pool is too small' }))
  expect(first.getByText('Strong evidence')).toBeTruthy()
  expect(first.getByText(/Summary of E2/)).toBeTruthy()
  expect(first.getByText(/Summary of E3/)).toBeTruthy()
  const second = within(screen.getByRole('article', { name: 'The network is slow' }))
  expect(second.getByText('Weak evidence')).toBeTruthy()
  expect(second.getByText('None found')).toBeTruthy()
  expect(screen.getByText('2027-01-01 10:05 UTC')).toBeTruthy()
  expect(screen.getByText('1 record')).toBeTruthy()
})

test('says what it means that no cause was found', async () => {
  open({ dataGaps: ['Traces are not collected'] }, { status: 'inconclusive' })
  await screen.findByText(/That is a valid result/)
  expect(screen.queryByRole('article')).toBeNull()
})

test('says what it means that there are only weak explanations', async () => {
  open({ hypotheses: [hypothesis({ strength: 'weak' })], evidence: [evidence('E1')] }, { status: 'inconclusive' })
  await screen.findByText(/These explanations have only weak evidence/)
})

test('reads a report in which almost everything is missing', async () => {
  open({ model: null, summary: 'No warnings were found.' }, { status: 'inconclusive' })
  await screen.findByText('No AI model was asked. The summary says why.')
  expect(screen.queryByRole('heading', { name: 'What changed' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Next steps' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Evidence' })).toBeNull()
})

test('names test output first', async () => {
  open({ testOutput: true, model: 'fake' })
  await screen.findByText('Test output. It says nothing about the incident.')
  expect(screen.queryByText(/Written by/)).toBeNull()
})

test('everything from telemetry and the model is plain text', async () => {
  const attack = '<img src=x onerror="window.planted=1"> [link](https://evil.example) https://evil.example'
  open(
    {
      summary: attack,
      hypotheses: [hypothesis({ statement: attack, supports: ['E3', attack] })],
      evidence: [evidence('E3', { summary: attack })],
      nextSteps: [attack],
      dataGaps: [attack],
      timeline: [{ at: '2027-01-01T10:05:00Z', evidence: 'E3', text: attack }],
    },
    {},
    { [`GET ${PATH}/evidence/evidence-E3`]: () => json({ ...DETAILS, excerpt: attack, query: { contains: attack } }) },
  )
  await userEvent.click((await screen.findAllByRole('link', { name: 'E3' }))[0]!)
  await waitFor(() => expect(document.body.textContent.split('<img src=x').length).toBeGreaterThan(8))
  expect(document.querySelector('img')).toBeNull()
  const addresses = [...document.querySelectorAll('a')].map((link) => link.getAttribute('href'))
  expect(addresses.filter((address) => !/^(\/|#)/.test(address ?? ''))).toEqual([])
})

test('a label opens its evidence, which is loaded once', async () => {
  const api = open(
    { hypotheses: [hypothesis({ supports: ['E3', 'E99'] })], evidence: [evidence('E1'), evidence('E3')] },
    {},
    { [`GET ${PATH}/evidence/evidence-E3`]: () => json(DETAILS) },
  )
  const link = await screen.findByRole('link', { name: 'E3' })
  expect(screen.queryByRole('link', { name: 'E99' })).toBeNull()
  expect(screen.getByText(/E99/)).toBeTruthy()
  const opened = () => api.calls.filter(({ path }) => path.includes('/evidence/')).map(({ path }) => path)
  expect(opened()).toEqual([])
  await userEvent.click(link)
  await screen.findByText('pool empty after 30 s')
  expect(document.activeElement?.tagName).toBe('SUMMARY')
  expect(document.activeElement?.textContent).toContain('E3')
  expect(screen.getByText('pool empty after # s')).toBeTruthy()
  expect(screen.getByText('ERROR')).toBeTruthy()
  expect(document.body.textContent).not.toContain('unknown-key')
  await userEvent.click(document.activeElement!)
  await userEvent.click(link)
  expect(opened()).toEqual([`${PATH}/evidence/evidence-E3`])
})

test('evidence that cannot be loaded leaves the rest of the report', async () => {
  open({ evidence: [evidence('E3')] }, {}, { [`GET ${PATH}/evidence/evidence-E3`]: broken })
  await userEvent.click(await screen.findByText('Summary of E3'))
  await screen.findByText('OpsPilot does not answer. Try again in a moment.')
  expect(screen.getByText('The pool ran out of connections')).toBeTruthy()
})

test('a report that could not be loaded comes by itself', async () => {
  const api = open({}, {}, { [`GET ${PATH}/report`]: broken })
  await screen.findByText('OpsPilot does not answer. Try again in a moment.')
  api.routes[`GET ${PATH}/report`] = () => json(report())
  await screen.findByText('The pool ran out of connections', undefined, { timeout: 3000 })
})

test('evidence that could not be loaded comes by itself', async () => {
  const api = open({ evidence: [evidence('E3')] }, {}, { [`GET ${PATH}/evidence/evidence-E3`]: broken })
  await userEvent.click(await screen.findByText('Summary of E3'))
  await screen.findByText('OpsPilot does not answer. Try again in a moment.')
  api.routes[`GET ${PATH}/evidence/evidence-E3`] = () => json(DETAILS)
  await screen.findByText('pool empty after 30 s', undefined, { timeout: 3000 })
})

test('does not say that nothing was found when not everything was read', async () => {
  open({ model: null, summary: 'Not everything could be read in time, and the rest is empty.' }, { status: 'inconclusive' })
  await screen.findByText(/^Not everything could be read/)
  expect(document.body.textContent).not.toMatch(/nothing was found|nothing to explain/)
  expect(screen.getByText(/See below what is not known/)).toBeTruthy()
})
