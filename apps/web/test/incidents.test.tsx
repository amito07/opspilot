import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import NewIncidentPage from '@/app/(signed-in)/incidents/new/page'
import IncidentsPage from '@/app/(signed-in)/incidents/page'
import type { Role } from '@/lib/types'
import { broken, fakeApi, type Handler, json, me } from './fake-api'
import { incident, INCIDENT_ID, SHOP, STOCK } from './incident-data'
import { renderPage } from './page'
import { router } from './router'

function open(role: Role, routes: Record<string, Handler> = {}) {
  return fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    'GET /v1/services': () => json({ services: [SHOP, STOCK] }),
    'GET /v1/incidents': () => json({ incidents: [incident()], nextCursor: null }),
    'POST /v1/incidents': () => json(incident(), 201),
    ...routes,
  })
}

const input = (label: string) => screen.findByLabelText<HTMLInputElement>(label)

test('lists the incidents, and loads more', async () => {
  const api = open('viewer', {
    'GET /v1/incidents': ({ path }) =>
      path.includes('cursor=')
        ? json({ incidents: [incident({ id: 'older', number: 3, title: 'An older one' })], nextCursor: null })
        : json({ incidents: [incident()], nextCursor: INCIDENT_ID }),
  })
  renderPage(<IncidentsPage />)
  const link = await screen.findByRole('link', { name: 'Payments are slow' })
  expect(link.getAttribute('href')).toBe(`/incidents/${INCIDENT_ID}`)
  expect(screen.getByText('INC-014')).toBeTruthy()
  expect(screen.getByText(/2027-01-01 10:00 UTC/)).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'New incident' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('INC-003')
  expect(screen.getByText('INC-014')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  expect(api.sent('GET', '/v1/incidents').at(-1)!.path).toContain(`cursor=${INCIDENT_ID}`)
})

test('keeps the filters in the address', async () => {
  router.go('/incidents?status=resolved')
  const api = open('engineer', { 'GET /v1/incidents': () => json({ incidents: [], nextCursor: null }) })
  renderPage(<IncidentsPage />)
  await screen.findByText('No incident matches these filters.')
  expect((await input('Status')).value).toBe('resolved')
  await screen.findByRole('option', { name: 'stock' })
  await userEvent.selectOptions(await input('Service'), 'stock')
  expect(router.path).toBe(`/incidents?status=resolved&serviceId=${STOCK.id}`)
  await waitFor(() => expect(api.calls.at(-1)!.path).toContain(`status=resolved&serviceId=${STOCK.id}`))
})

test('ignores a filter in the address that the API does not know', async () => {
  router.go('/incidents?status=planted&serviceId=x')
  const api = open('viewer')
  renderPage(<IncidentsPage />)
  await screen.findByText('INC-014')
  expect(api.calls.filter(({ path }) => path.includes('planted'))).toEqual([])
})

test('without services, says what comes first', async () => {
  const none = { 'GET /v1/services': () => json({ services: [] }), 'GET /v1/incidents': () => json({ incidents: [], nextCursor: null }) }
  open('admin', none)
  const { unmount } = renderPage(<NewIncidentPage />)
  await screen.findByText(/An incident belongs to a service/)
  expect(screen.getAllByRole('link', { name: 'Create a service' })[0]!.getAttribute('href')).toBe('/services')
  unmount()
  open('engineer', none)
  renderPage(<NewIncidentPage />)
  await screen.findByText(/Ask an admin to create a service/)
})

test('a viewer cannot open the form', async () => {
  open('viewer')
  renderPage(<NewIncidentPage />)
  await screen.findByText('Your role can read incidents, but not create them.')
})

async function fillIn() {
  renderPage(<NewIncidentPage />)
  await screen.findByRole('option', { name: 'shop' })
  await userEvent.selectOptions(await input('Service'), 'shop')
  await userEvent.selectOptions(await input('Environment'), 'staging')
  await userEvent.type(await input('Title'), 'Payments are slow')
  await userEvent.click(screen.getByRole('button', { name: 'Last hour' }))
}

const create = () => screen.getByRole('button', { name: /Create incident/ })

test('creates one incident for two quick submits', async () => {
  const api = open('engineer')
  await fillIn()
  fireEvent.click(create())
  fireEvent.click(create())
  await waitFor(() => expect(router.path).toBe(`/incidents/${INCIDENT_ID}`))
  fireEvent.click(create())
  const sent = api.sent('POST', '/v1/incidents')
  expect(sent).toHaveLength(1)
  const body = sent[0]!.body as { from: string; to: string }
  expect(body).toMatchObject({ environmentId: 'e2', title: 'Payments are slow', severity: 'sev3' })
  expect(Date.parse(body.to) - Date.parse(body.from)).toBe(60 * 60 * 1000)
  expect(Date.now() - Date.parse(body.to)).toBeLessThan(120_000)
  expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(body.to))
})

test('another service clears the environment, unless it has only one', async () => {
  open('engineer')
  await fillIn()
  expect((await input('Environment')).value).toBe('e2')
  await userEvent.selectOptions(await input('Service'), 'stock')
  expect((await input('Environment')).value).toBe('e3')
  await userEvent.selectOptions(await input('Service'), 'shop')
  expect((await input('Environment')).value).toBe('')
})

test('checks the form before it is sent, and moves to what is missing', async () => {
  const api = open('engineer')
  await fillIn()
  fireEvent.change(await input('From (UTC)'), { target: { value: '2027-01-01T04:00' } })
  fireEvent.change(await input('To (UTC)'), { target: { value: '2027-01-01T10:01' } })
  await userEvent.click(create())
  await screen.findByText(/at most 6 hours/)
  expect(document.activeElement).toBe(await input('To (UTC)'))
  await userEvent.clear(await input('Title'))
  await userEvent.click(create())
  expect(document.activeElement).toBe(await input('Title'))
  expect(api.sent('POST', '/v1/incidents')).toEqual([])
})

test('shows the window in the time zone of the person too', async () => {
  open('engineer')
  await fillIn()
  fireEvent.change(await input('From (UTC)'), { target: { value: '2027-01-01T04:00' } })
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions()
  const hint = document.getElementById((await input('From (UTC)')).getAttribute('aria-describedby')!)!
  expect(hint.textContent).toContain(timeZone)
})

test('a lost answer keeps the form and warns of a double', async () => {
  open('engineer', { 'POST /v1/incidents': broken })
  await fillIn()
  await userEvent.click(create())
  await screen.findByText(/This may have been saved\. Check before you send it again\./)
  expect((await input('Title')).value).toBe('Payments are slow')
})

test('says when a secret was removed from the title', async () => {
  open('engineer', { 'POST /v1/incidents': () => json(incident({ title: 'Payments [removed]' }), 201) })
  await fillIn()
  await userEvent.click(create())
  await screen.findByText('Something that looked like a secret was removed.')
})

test('a filter by a service of another organization is dropped', async () => {
  router.go('/incidents?status=open&serviceId=01900000-0000-7000-8000-000000000099')
  open('viewer')
  renderPage(<IncidentsPage />)
  await waitFor(() => expect(router.path).toBe('/incidents?status=open'))
  await screen.findByText('INC-014')
})
