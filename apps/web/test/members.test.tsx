import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import MembersPage from '@/app/(signed-in)/members/page'
import type { Invite, Member, Role } from '@/lib/types'
import { empty, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { renderPage } from './page'

const ADA = { id: 'm1', email: 'ada@example.com', name: 'Ada', role: 'admin', createdAt: '2027-01-01T08:00:00.000Z' } as const
const GRACE = { id: 'm2', email: 'grace@example.com', name: 'Grace', role: 'engineer', createdAt: '2027-01-01T08:00:00.000Z' } as const

function open(routes: Record<string, Handler> = {}, role: Role = 'admin') {
  const members: Member[] = [ADA, GRACE]
  const invites: Invite[] = []
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    'GET /v1/members': () => json({ members }),
    'GET /v1/invites': () => json({ invites }),
    ...routes,
  })
  renderPage(<MembersPage />)
  return { ...api, members, invites }
}

const dialog = () => within(screen.getByRole('dialog'))
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const pressIn = (name: string) => userEvent.click(dialog().getByRole('button', { name }))

test('a viewer is told that this page is for admins', async () => {
  const api = open({}, 'viewer')
  await screen.findByText('Only admins can see this.')
  expect(screen.getByText('Ask an admin of your organization.')).toBeTruthy()
  expect(api.sent('GET', '/v1/members')).toEqual([])
})

test('invites somebody with a link that has its token after the #', async () => {
  const { invites, sent } = open({
    'POST /v1/invites': () => {
      invites.push({
        id: 'i1',
        email: 'new@example.com',
        role: 'viewer',
        status: 'open',
        createdAt: '2027-01-01T10:00:00.000Z',
        expiresAt: '2027-01-04T10:00:00.000Z',
      })
      return json({ id: 'i1', token: 'planted-token', expiresAt: '2027-01-04T10:00:00.000Z' }, 201)
    },
  })
  await press('Invite somebody')
  await userEvent.type(dialog().getByLabelText('Email'), 'new@example.com')
  await userEvent.selectOptions(dialog().getByLabelText('Role'), 'viewer')
  await pressIn('Create invite')
  const link = await dialog().findByLabelText<HTMLInputElement>('Link')
  expect(link.value).toBe(`${window.location.origin}/invite#planted-token`)
  expect(dialog().getByText(/OpsPilot sends no email\. Give this link only to new@example\.com/)).toBeTruthy()
  expect(sent('POST', '/v1/invites')).toMatchObject([{ body: { email: 'new@example.com', role: 'viewer' } }])
  await pressIn('Close')
  await pressIn('Close without copying')
  expect((await screen.findByText('2027-01-04 10:00 UTC')).parentElement!.textContent).toBe('Open until 2027-01-04 10:00 UTC')
  expect(document.documentElement.outerHTML).not.toContain('planted-token')
})

test('says in words why an invite or a reset link is refused', async () => {
  open({
    'POST /v1/invites': () => refuse(409, 'already_member', 'That email already belongs to a member'),
    'POST /v1/members/m2/password-reset': () => refuse(409, 'operator_reset_required', 'Only the operator can reset it'),
  })
  await press('Invite somebody')
  await userEvent.type(dialog().getByLabelText('Email'), 'ada@example.com{Enter}')
  await dialog().findByText('That email already belongs to a member')
  await pressIn('Cancel')
  await press('Reset link for Grace')
  await pressIn('Create reset link')
  await dialog().findByText('Only the operator can reset it')
})

test('makes a reset link', async () => {
  open({ 'POST /v1/members/m2/password-reset': () => json({ token: 'planted', expiresAt: '2027-01-02T10:00:00.000Z' }, 201) })
  await press('Reset link for Grace')
  await pressIn('Create reset link')
  expect((await dialog().findByLabelText<HTMLInputElement>('Link')).value).toBe(`${window.location.origin}/reset#planted`)
  expect(dialog().getByText(/grace@example\.com/)).toBeTruthy()
})

test('cancels an invite after asking', async () => {
  const invite = { email: 'new@example.com', role: 'viewer', createdAt: '2027-01-01T10:00:00.000Z', expiresAt: '2027-01-01T11:00:00.000Z' } as const
  const { invites, sent } = open({
    'DELETE /v1/invites/i1': () => {
      invites.length = 0
      return empty()
    },
  })
  invites.push({ ...invite, id: 'i1', status: 'expired' })
  await screen.findByText(/Expired/)
  await press('Cancel the invite for new@example.com')
  expect(sent('DELETE', '/v1/invites/i1')).toEqual([])
  await pressIn('Cancel the invite')
  await waitFor(() => expect(screen.queryByText('new@example.com')).toBeNull())
})

test('keeps the last admin, and shows the role that stayed', async () => {
  open({ 'PATCH /v1/members/m1': () => refuse(409, 'last_admin', 'An organization needs at least one admin') })
  await press('Change role of Ada')
  await userEvent.selectOptions(dialog().getByLabelText('Role'), 'viewer')
  await pressIn('Change role')
  await dialog().findByText('An organization needs at least one admin')
  await pressIn('Cancel')
  const row = (await screen.findByText('ada@example.com', { selector: 'li *' })).closest('li')!
  expect(within(row).getByText('Admin')).toBeTruthy()
})

test('whoever gives up their own role no longer sees the page', async () => {
  const api = open({
    'PATCH /v1/members/m1': () => {
      api.routes['GET /v1/auth/me'] = () => json(me('viewer'))
      return json({ ...ADA, role: 'viewer' })
    },
  })
  await press('Change role of Ada')
  await userEvent.selectOptions(dialog().getByLabelText('Role'), 'viewer')
  await pressIn('Change role')
  await screen.findByText('Only admins can see this.')
  expect(screen.queryByText('grace@example.com')).toBeNull()
})

test('removes a member after asking', async () => {
  const { members, sent } = open({
    'DELETE /v1/members/m2': () => {
      members.pop()
      return empty()
    },
  })
  await press('Remove Grace')
  expect(dialog().getByText(/grace@example\.com/)).toBeTruthy()
  expect(sent('DELETE', '/v1/members/m2')).toEqual([])
  await pressIn('Remove')
  await waitFor(() => expect(screen.queryByText('grace@example.com')).toBeNull())
})

test('renames the organization', async () => {
  const api = open({
    'PATCH /v1/organization': () => {
      const { user, organizations, activeOrganization } = me()
      const renamed = { ...activeOrganization!, name: 'Acme Ltd' }
      api.routes['GET /v1/auth/me'] = () => json({ user, activeOrganization: renamed, organizations: [renamed, organizations[1]] })
      return json({ id: renamed.id, name: renamed.name })
    },
  })
  const field = await screen.findByLabelText<HTMLInputElement>('Name of the organization')
  expect(field.value).toBe('Acme')
  await userEvent.type(field, ' Ltd{Enter}')
  await screen.findByRole('option', { name: 'Acme Ltd' })
  expect(api.sent('PATCH', '/v1/organization')).toMatchObject([{ body: { name: 'Acme Ltd' } }])
})
