import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import InvestigationPage from '@/app/(signed-in)/incidents/[id]/investigations/[investigationId]/page'
import type { IncidentDetail, Investigation, Review, Role } from '@/lib/types'
import { broken, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { detail, evidence, hypothesis, HYPOTHESIS_ID, INCIDENT_ID, investigation, INVESTIGATION_ID, report } from './incident-data'
import { renderPage } from './page'
import { router } from './router'

const INCIDENT = `/v1/incidents/${INCIDENT_ID}`
const PATH = `/v1/investigations/${INVESTIGATION_ID}`
const REVIEWS = `/v1/hypotheses/${HYPOTHESIS_ID}/reviews`
const START = `${INCIDENT}/investigations`
const NEXT_ID = '01900000-0000-7000-8000-000000000052'

let count = 0
const review = (changes: Partial<Review> = {}): Review => ({
  id: `review-${++count}`,
  decision: 'accepted',
  note: null,
  reviewer: { name: 'Ada' },
  createdAt: '2027-01-01T11:00:00.000Z',
  ...changes,
})

function open({
  role = 'engineer',
  reviews = [],
  incident = {},
  shown = {},
  routes = {},
}: {
  role?: Role
  reviews?: Review[]
  incident?: Partial<IncidentDetail>
  shown?: Partial<Investigation>
  routes?: Record<string, Handler>
} = {}) {
  router.setParams({ id: INCIDENT_ID, investigationId: INVESTIGATION_ID })
  const own = investigation({ status: 'completed', ...shown })
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    [`GET ${INCIDENT}`]: () => json(detail({ investigations: [own], ...incident })),
    [`GET ${PATH}`]: () => json(own),
    [`GET ${PATH}/steps`]: () => json({ attempt: 1, steps: [] }),
    [`GET ${PATH}/report`]: () => json(report({ hypotheses: [hypothesis({ reviews })], evidence: [evidence('E1')] })),
    ...routes,
  })
  renderPage(<InvestigationPage />)
  return api
}

const dialog = () => within(screen.getByRole('dialog'))
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const pressIn = (name: string) => userEvent.click(dialog().getByRole('button', { name }))

test.each([
  ['Accept', 'accepted', 'Accepted'],
  ['Reject', 'rejected', 'Rejected'],
  ['Mark as confirmed cause', 'confirmed', 'Confirmed cause'],
])('%s sends its decision once, and shows it with one by a colleague', async (button, decision, shownAs) => {
  const reviews: Review[] = []
  const api = open({
    reviews,
    routes: {
      [`POST ${REVIEWS}`]: () => {
        const own = review({ decision, note: 'Seen it' })
        reviews.unshift(own, review({ decision: 'rejected', reviewer: { name: 'Grace' } }))
        return json(own, 201)
      },
    },
  })
  await press(button)
  await userEvent.type(dialog().getByLabelText('Note (optional)'), 'Seen it')
  await userEvent.dblClick(dialog().getByRole('button', { name: button }))
  await screen.findAllByText(shownAs)
  expect(screen.getByText('Seen it')).toBeTruthy()
  expect(screen.getByText('Earlier reviews (1)')).toBeTruthy()
  expect(screen.getByText('Grace')).toBeTruthy()
  expect(api.sent('POST', REVIEWS).map(({ body }) => body)).toEqual([{ decision, note: 'Seen it' }])
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a review without a note sends none, also in a closed incident', async () => {
  const api = open({ incident: { status: 'closed' }, routes: { [`POST ${REVIEWS}`]: () => json(review(), 201) } })
  await press('Accept')
  await userEvent.type(dialog().getByLabelText('Note (optional)'), '   ')
  await pressIn('Accept')
  await waitFor(() => expect(api.sent('POST', REVIEWS).map(({ body }) => body)).toEqual([{ decision: 'accepted' }]))
})

test('a viewer reads the reviews, also by somebody who has left', async () => {
  open({ role: 'viewer', reviews: [review({ reviewer: { name: null }, note: '<b>note</b>' })] })
  await screen.findByText('A former member')
  expect(screen.getByText('<b>note</b>')).toBeTruthy()
  for (const name of ['Accept', 'Reject', 'Mark as confirmed cause', 'Follow up']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
})

test('a review whose answer is lost keeps its note and warns', async () => {
  open({ routes: { [`POST ${REVIEWS}`]: broken } })
  await press('Accept')
  await userEvent.type(dialog().getByLabelText('Note (optional)'), 'Seen it')
  await pressIn('Accept')
  await dialog().findByText(/This may have been saved/)
  expect(dialog().getByLabelText<HTMLTextAreaElement>('Note (optional)').value).toBe('Seen it')
})

test('says when a secret was removed from a note', async () => {
  open({ routes: { [`POST ${REVIEWS}`]: () => json(review({ note: 'key [removed]' }), 201) } })
  await press('Accept')
  await userEvent.type(dialog().getByLabelText('Note (optional)'), 'key planted')
  await pressIn('Accept')
  await screen.findByText('Something that looked like a secret was removed.')
})

const keys = (api: ReturnType<typeof fakeApi>) => api.sent('POST', START).map(({ headers }) => headers.get('Idempotency-Key'))

test('a follow-up keeps its key after a lost answer, until the note changes, and opens', async () => {
  const api = open({ routes: { [`POST ${START}`]: broken } })
  await press('Follow up')
  const note = dialog().getByLabelText('What should it look at? (optional)')
  await userEvent.type(note, 'The cache')
  await pressIn('Start')
  await dialog().findByText('OpsPilot does not answer. Try again in a moment.')
  await pressIn('Start')
  await waitFor(() => expect(keys(api)).toHaveLength(2))
  await userEvent.type(note, 's')
  const next = investigation({ id: NEXT_ID, parentInvestigationId: INVESTIGATION_ID, note: 'The caches', status: 'queued' })
  api.routes[`POST ${START}`] = () => json(next, 201)
  await pressIn('Start')
  await waitFor(() => expect(router.path).toBe(`/incidents/${INCIDENT_ID}/investigations/${NEXT_ID}`))
  const [first, second, third] = keys(api)
  expect(second).toBe(first)
  expect(third).not.toBe(first)
  expect(api.sent('POST', START).at(-1)!.body).toEqual({ parentInvestigationId: INVESTIGATION_ID, note: 'The caches' })
})

test('a follow-up needs no note', async () => {
  const api = open({ routes: { [`POST ${START}`]: () => json(investigation({ id: NEXT_ID }), 201) } })
  await press('Follow up')
  await pressIn('Start')
  await waitFor(() => expect(api.sent('POST', START).map(({ body }) => body)).toEqual([{ parentInvestigationId: INVESTIGATION_ID }]))
})

test('shows what a follow-up is about', async () => {
  open({ shown: { parentInvestigationId: NEXT_ID, note: 'Look at the cache' } })
  const link = await screen.findByRole('link', { name: 'an earlier investigation' })
  expect(link.getAttribute('href')).toBe(`/incidents/${INCIDENT_ID}/investigations/${NEXT_ID}`)
  expect(screen.getByText('Look at the cache')).toBeTruthy()
})

test('says why there is no follow-up now', async () => {
  const running = investigation({ id: NEXT_ID, status: 'running' })
  open({ incident: { investigations: [running, investigation({ status: 'completed' })] } })
  const link = await screen.findByRole('link', { name: 'Another investigation' })
  expect(link.getAttribute('href')).toContain(NEXT_ID)
  expect(screen.queryByRole('button', { name: 'Follow up' })).toBeNull()
})

test('a closed incident must be reopened for a follow-up', async () => {
  open({ incident: { status: 'closed' } })
  await screen.findByText('The incident is closed. Reopen it to follow up.')
  expect(screen.queryByRole('button', { name: 'Follow up' })).toBeNull()
})

test('a follow-up that is refused says why', async () => {
  open({ routes: { [`POST ${START}`]: () => refuse(409, 'parent_not_finished', 'The earlier investigation has not finished') } })
  await press('Follow up')
  await pressIn('Start')
  await dialog().findByText('The earlier investigation has not finished')
})

test('a saved review appears by itself when the report cannot be loaded at first', async () => {
  const reviews: Review[] = []
  const api = open({ reviews })
  const good = api.routes[`GET ${PATH}/report`]!
  api.routes[`POST ${REVIEWS}`] = () => {
    reviews.unshift(review({ note: 'Seen it' }))
    api.routes[`GET ${PATH}/report`] = broken
    return json(reviews[0], 201)
  }
  await press('Accept')
  await pressIn('Accept')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(api.sent('GET', `${PATH}/report`)).toHaveLength(2))
  api.routes[`GET ${PATH}/report`] = good
  await screen.findByText('Seen it', undefined, { timeout: 3000 })
})

test('a follow-up of an incident that somebody else has closed shows how it is now', async () => {
  const api = open()
  api.routes[`POST ${START}`] = () => {
    api.routes[`GET ${INCIDENT}`] = () => json(detail({ status: 'closed' }))
    return refuse(409, 'incident_closed', 'The incident is closed')
  }
  await press('Follow up')
  await pressIn('Start')
  await screen.findByText('Somebody else has changed this incident. This is how it is now.')
  await screen.findByText('The incident is closed. Reopen it to follow up.')
  expect(screen.queryByRole('dialog')).toBeNull()
})
