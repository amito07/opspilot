import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import IncidentPage from '@/app/(signed-in)/incidents/[id]/page'
import type { IncidentDetail, Role, TimelineEntry } from '@/lib/types'
import { broken, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { detail, entry, incident, INCIDENT_ID, investigation, INVESTIGATION_ID } from './incident-data'
import { renderPage } from './page'
import { router } from './router'

const PATH = `/v1/incidents/${INCIDENT_ID}`

function open(role: Role, shown: Partial<IncidentDetail> = {}, entries: TimelineEntry[] = [], routes: Record<string, Handler> = {}) {
  router.setParams({ id: INCIDENT_ID })
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    [`GET ${PATH}`]: () => json(detail(shown)),
    [`GET ${PATH}/timeline`]: () => json({ entries, nextCursor: null }),
    ...routes,
  })
  renderPage(<IncidentPage />)
  return api
}

const button = (name: string) => screen.queryByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))

test('shows what was written as text, never as HTML', async () => {
  const html = '<img src=x onerror="window.planted=1">'
  const comment = `${html}\nsecond line`
  open('engineer', { title: html }, [entry('incident.commented', { comment, actor: { type: 'user', name: html } })])
  await screen.findByRole('heading', { level: 1, name: new RegExp('<img src=x') })
  const written = await screen.findByText((_, element) => element?.textContent === comment)
  expect(written.textContent).toBe(comment)
  expect(document.querySelector('img')).toBeNull()
})

test('tells the timeline in sentences, and survives what it does not know', async () => {
  open('viewer', {}, [
    entry('hypothesis.reviewed', { details: { decision: 'accepted' } }),
    entry('incident.exploded', { details: { planted: true } }),
    entry('investigation.finished', { actor: { type: 'system', name: null } }),
    entry('incident.status_changed', { details: { from: 'open', to: 'resolved' }, actor: { type: 'operator', name: null } }),
    entry('incident.updated', { details: { fields: ['title', 'severity'], severity: { from: 'sev3', to: 'sev2' } } }),
    entry('incident.updated', { details: {} }),
    entry('incident.created', { actor: { type: 'user', name: null } }),
  ])
  await screen.findByText(/changed the status from open to resolved/)
  expect(screen.getByText(/The operator/)).toBeTruthy()
  expect(screen.getByText(/changed the title, and the severity from sev3 to sev2/)).toBeTruthy()
  expect(screen.getByText(/A former member/)).toBeTruthy()
  expect(screen.getByText(/incident\.exploded/)).toBeTruthy()
})

test('loads older entries', async () => {
  open('viewer', {}, [], {
    [`GET ${PATH}/timeline`]: ({ path }) =>
      path.includes('cursor=c1')
        ? json({ entries: [entry('incident.created')], nextCursor: null })
        : json({ entries: [entry('incident.commented', { comment: 'newest' })], nextCursor: 'c1' }),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await screen.findByText(/created the incident/)
  expect(screen.getByText('newest')).toBeTruthy()
})

test('a viewer only reads', async () => {
  open('viewer')
  await screen.findByRole('heading', { level: 1, name: /Payments are slow/ })
  for (const name of ['Edit', 'Resolve', 'Mark as investigating', 'Add comment']) expect(button(name)).toBeNull()
})

test.each([
  ['open', ['Mark as investigating', 'Resolve'], ['Close', 'Reopen']],
  ['investigating', ['Resolve'], ['Mark as investigating', 'Close', 'Reopen']],
  ['resolved', ['Close', 'Reopen'], ['Mark as investigating', 'Resolve']],
  ['closed', ['Reopen'], ['Mark as investigating', 'Resolve', 'Close', 'Edit']],
] as const)('an incident that is %s offers only what comes next', async (status, offered, missing) => {
  open('engineer', { status })
  await screen.findByRole('button', { name: offered[0] })
  for (const name of offered) expect(button(name), name).toBeTruthy()
  for (const name of missing) expect(button(name), name).toBeNull()
  expect(button('Add comment')).toBeTruthy()
})

test('changes the status', async () => {
  let status = 'open'
  const api = open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ status })),
    [`PATCH ${PATH}`]: () => json(incident({ status: (status = 'resolved') })),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Resolve' }))
  await screen.findByRole('button', { name: 'Close' })
  expect(api.sent('PATCH', PATH)).toMatchObject([{ body: { status: 'resolved' } }])
  await waitFor(() => expect(api.sent('GET', `${PATH}/timeline`).length).toBeGreaterThan(1))
})

test('shows how it is now when somebody else was faster', async () => {
  let status = 'open'
  open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ status })),
    [`PATCH ${PATH}`]: () => {
      status = 'closed'
      return refuse(409, 'invalid_transition', 'The incident cannot change')
    },
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Mark as investigating' }))
  await screen.findByText('Somebody else has changed this incident. This is how it is now.')
  await screen.findByText(/The incident is closed/)
  expect(button('Mark as investigating')).toBeNull()
})

test('edits the title and severity, and says when a secret was removed', async () => {
  let title = 'Payments are slow'
  const api = open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ title })),
    [`PATCH ${PATH}`]: () => json(incident({ title: (title = 'Key [removed]'), severity: 'sev1' })),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  await userEvent.clear(dialog().getByLabelText('Title'))
  await userEvent.type(dialog().getByLabelText('Title'), 'Key planted')
  await userEvent.selectOptions(dialog().getByLabelText('Severity'), 'sev1')
  await userEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await screen.findByRole('heading', { level: 1, name: /Key \[removed\]/ })
  await screen.findByText('Something that looked like a secret was removed.')
  expect(api.sent('PATCH', PATH)).toMatchObject([{ body: { title: 'Key planted', severity: 'sev1' } }])
})

test('sends a comment once, empties the field and shows it', async () => {
  const entries: TimelineEntry[] = []
  const api = open('engineer', {}, entries, {
    [`POST ${PATH}/comments`]: () => {
      entries.unshift(entry('incident.commented', { comment: 'Looking at it' }))
      return json({ id: 'c', body: 'Looking at it', createdAt: '2027-01-01T10:31:00.000Z' }, 201)
    },
  })
  const field = await screen.findByLabelText<HTMLTextAreaElement>('Comment')
  await userEvent.type(field, '  Looking at it ')
  await userEvent.dblClick(screen.getByRole('button', { name: 'Add comment' }))
  await screen.findByText('Looking at it')
  expect(field.value).toBe('')
  expect(api.sent('POST', `${PATH}/comments`)).toHaveLength(1)
  expect(screen.queryByText(/looked like a secret/)).toBeNull()
})

test('keeps a comment that could not be sent', async () => {
  open('engineer', { status: 'closed' }, [], { [`POST ${PATH}/comments`]: broken })
  const field = await screen.findByLabelText<HTMLTextAreaElement>('Comment')
  await userEvent.type(field, 'Looking at it')
  await userEvent.click(screen.getByRole('button', { name: 'Add comment' }))
  await screen.findByText(/This may have been saved/)
  expect(field.value).toBe('Looking at it')
})

test('lists the investigations, and links to them from the timeline too', async () => {
  const entries = [
    entry('investigation.started', { targetId: INVESTIGATION_ID }),
    entry('hypothesis.reviewed', { targetId: 'h', details: { decision: 'confirmed', investigationId: INVESTIGATION_ID } }),
    entry('hypothesis.reviewed', { targetId: 'h' }),
  ]
  open('viewer', { investigations: [investigation({ status: 'completed' })] }, entries)
  const link = await screen.findByRole('link', { name: /2027-01-01 10:40 UTC/ })
  const path = `/incidents/${INCIDENT_ID}/investigations/${INVESTIGATION_ID}`
  expect(link.getAttribute('href')).toBe(path)
  expect(screen.getByText('Completed')).toBeTruthy()
  const links = (await screen.findAllByRole('link', { name: 'Open the investigation' })).map((item) => item.getAttribute('href'))
  expect(links).toEqual([path, path])
  expect(screen.getByText(/marked an explanation as the confirmed cause/)).toBeTruthy()
})

test('offers an investigation only to those who can start one, and only when none runs', async () => {
  const offered = async (role: Role, shown: Partial<IncidentDetail>) => {
    router.reset()
    open(role, shown)
    await screen.findByRole('heading', { level: 1, name: /Payments are slow/ })
    const isOffered = button('Investigate') !== null
    cleanup()
    return isOffered
  }
  expect(await offered('engineer', { investigations: [investigation({ status: 'failed' })] })).toBe(true)
  expect(await offered('viewer', {})).toBe(false)
  expect(await offered('engineer', { status: 'closed' })).toBe(false)
  for (const status of ['queued', 'running']) {
    expect(await offered('engineer', { investigations: [investigation({ status })] })).toBe(false)
  }
})

test('follows a running investigation, and then loads the timeline again', async () => {
  let status = 'running'
  const api = open('viewer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ investigations: [investigation({ status })] })),
  })
  await screen.findByText('Running')
  const before = api.sent('GET', `${PATH}/timeline`).length
  status = 'completed'
  await screen.findByText('Completed', undefined, { timeout: 3000 })
  await waitFor(() => expect(api.sent('GET', `${PATH}/timeline`).length).toBeGreaterThan(before))
})

test('the second click of a double click does not press the button that took its place', async () => {
  let status = 'open'
  const api = open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ status })),
    [`PATCH ${PATH}`]: ({ body }) => json(incident({ status: (status = (body as { status: string }).status) })),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Mark as investigating' }), { detail: 1 })
  await waitFor(() => expect(button('Mark as investigating')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Resolve' }), { detail: 2 })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(api.sent('PATCH', PATH)).toMatchObject([{ body: { status: 'investigating' } }])
})

test('an edit sends only what was changed, also when somebody else changed the rest', async () => {
  let severity = 'sev3'
  const api = open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ severity })),
    [`PATCH ${PATH}`]: () => json(incident({ title: 'Payments are slower', severity })),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  await userEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.sent('PATCH', PATH)).toEqual([])
  await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
  severity = 'sev1'
  await userEvent.type(dialog().getByLabelText('Title'), 'er')
  await userEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.sent('PATCH', PATH).map(({ body }) => body)).toEqual([{ title: 'Payments are slower' }])
})

test('after a change of the status, the keyboard goes on from there', async () => {
  let status = 'open'
  open('engineer', {}, [], {
    [`GET ${PATH}`]: () => json(detail({ status })),
    [`PATCH ${PATH}`]: () => json(incident({ status: (status = 'resolved') })),
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Resolve' }))
  await waitFor(() => expect(document.activeElement?.textContent).toBe('Resolved'))
})
