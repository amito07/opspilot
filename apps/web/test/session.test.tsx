import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import MembersPage from '@/app/(signed-in)/members/page'
import { Frame } from '@/components/frame'
import { request, useApi } from '@/lib/api'
import { SessionProvider, useSession } from '@/lib/session'
import { ACME, broken, empty, fakeApi, GLOBEX, json, me, refuse } from './fake-api'
import { renderPage } from './page'
import { router } from './router'

function Names() {
  const { data } = useApi<{ names: string[] }>('names')
  const { can } = useSession()
  return (
    <p>
      {data?.names.join()} {can('engineer') ? 'may change' : 'may read'}
    </p>
  )
}

const show = () =>
  render(
    <SessionProvider>
      <Frame>
        <Names />
      </Frame>
    </SessionProvider>,
  )

const inGlobex = () => json(me('admin', { activeOrganization: GLOBEX }))

test('shows the page with the rights of the role', async () => {
  fakeApi({ 'GET /v1/auth/me': () => json(me('viewer')), 'GET /v1/names': () => json({ names: ['planted'] }) })
  show()
  await screen.findByText(/planted may read/)
  expect(screen.queryByRole('link', { name: 'Members' })).toBeNull()
})

test('when the session has ended, hides everything and goes to the login', async () => {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/names': () => json({ names: ['planted'] }) })
  router.go('/incidents/1?a=b')
  show()
  await screen.findByText(/planted/)
  api.routes['GET /v1/auth/me'] = () => refuse(401, 'not_signed_in')
  fireEvent.focus(window)
  await waitFor(() => expect(router.path).toBe(`/login?next=${encodeURIComponent('/incidents/1?a=b')}&ended=1`))
  expect(document.body.textContent).not.toContain('planted')
})

test('a refused request ends the session too', async () => {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/names': () => refuse(401, 'not_signed_in') })
  show()
  await waitFor(() => expect(router.path).toMatch(/^\/login/))
  expect(api.sent('GET', '/v1/names').length).toBeLessThan(3)
})

test('an organization that was switched in another tab clears the page and is announced', async () => {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/names': () => json({ names: ['planted'] }) })
  show()
  await screen.findByText(/planted/)
  expect(screen.getByRole('link', { name: 'Members' })).toBeTruthy()
  let answerNames = () => {}
  api.routes['GET /v1/names'] = () => new Promise((resolve) => (answerNames = () => resolve(json({ names: ['other'] }))))
  api.routes['GET /v1/auth/me'] = inGlobex
  fireEvent.focus(window)
  const notice = await screen.findByText('You are now working in Globex.')
  expect(notice.closest('[role=status]')).toBeTruthy()
  expect(document.body.textContent).not.toContain('planted')
  expect(screen.queryByRole('link', { name: 'Members' })).toBeNull()
  act(() => answerNames())
  await screen.findByText(/other may read/)
})

test('switches the organization and leaves the page of the old one', async () => {
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me()),
    'GET /v1/names': () => json({ names: [] }),
    'POST /v1/auth/active-organization': () => {
      api.routes['GET /v1/auth/me'] = inGlobex
      return empty()
    },
  })
  router.go('/incidents/1')
  show()
  await userEvent.selectOptions(await screen.findByLabelText('Organization'), 'Globex')
  await screen.findByText('You are now working in Globex.')
  expect(api.sent('POST', '/v1/auth/active-organization')).toMatchObject([{ body: { organizationId: GLOBEX.id } }])
  expect(router.path).toBe('/incidents')
})

test('explains what a person without an organization can do', async () => {
  fakeApi({ 'GET /v1/auth/me': () => json(me('viewer', { activeOrganization: null, organizations: [] })) })
  show()
  await screen.findByText(/You are not in an organization/)
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
})

test('can choose again after leaving the active organization', async () => {
  fakeApi({ 'GET /v1/auth/me': () => json(me('viewer', { activeOrganization: null, organizations: [ACME] })) })
  show()
  await screen.findByText(/Choose an organization/)
  expect(screen.getByRole('option', { name: 'Acme' })).toBeTruthy()
})

test('a first load that fails can be tried again', async () => {
  const api = fakeApi({ 'GET /v1/auth/me': broken, 'GET /v1/names': () => json({ names: ['planted'] }) })
  show()
  const again = await screen.findByRole('button', { name: 'Try again' })
  api.routes['GET /v1/auth/me'] = () => json(me())
  await userEvent.click(again)
  await screen.findByText(/planted/)
})

test('signs out', async () => {
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me()),
    'GET /v1/names': () => json({ names: ['planted'] }),
    'POST /v1/auth/logout': empty,
  })
  show()
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
  await waitFor(() => expect(router.path).toBe('/login'))
  expect(api.sent('POST', '/v1/auth/logout')).toHaveLength(1)
  expect(document.body.textContent).not.toContain('planted')
})

test('a change made before the page knows of another organization names the one it shows, and is refused', async () => {
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me()),
    'GET /v1/members': () => json({ members: [] }),
    'GET /v1/invites': () => json({ invites: [] }),
    'PATCH /v1/organization': ({ headers }) =>
      headers.get('X-Organization-Id') === GLOBEX.id ? json({}) : refuse(409, 'organization_changed'),
  })
  renderPage(<MembersPage />)
  const rename = await screen.findByRole('button', { name: 'Rename' })
  expect(api.sent('GET', '/v1/members')[0]!.headers.get('X-Organization-Id')).toBe(ACME.id)
  api.routes['GET /v1/auth/me'] = inGlobex
  await userEvent.click(rename)
  await screen.findByText('You are now working in Globex.')
  expect(api.sent('PATCH', '/v1/organization').map(({ headers }) => headers.get('X-Organization-Id'))).toEqual([ACME.id])
  expect(screen.getByText('Only admins can see this.')).toBeTruthy()
})

test('somebody who was never signed in is not told that a session ended', async () => {
  fakeApi({ 'GET /v1/auth/me': () => refuse(401, 'not_signed_in') })
  router.go('/incidents')
  show()
  await waitFor(() => expect(router.path).toBe('/login?next=%2Fincidents'))
})

test('several requests that are refused together end the session once', async () => {
  const slowly = (ms: number) => async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    return refuse(401, 'not_signed_in')
  }
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/names': () => json({ names: ['planted'] }) })
  router.go('/incidents/1')
  show()
  await screen.findByText(/planted/)
  api.routes['GET /v1/names'] = slowly(30)
  api.routes['GET /v1/auth/me'] = slowly(30)
  void request('GET', 'names').catch(() => {})
  void request('GET', 'names').catch(() => {})
  fireEvent.focus(window)
  const login = '/login?next=%2Fincidents%2F1&ended=1'
  await waitFor(() => expect(router.path).toBe(login))
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)))
  expect(router.path).toBe(login)
})
