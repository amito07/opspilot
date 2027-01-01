import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import InvitePage from '@/app/(public)/invite/page'
import ResetPage from '@/app/(public)/reset/page'
import { empty, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { router } from './router'

const TOKEN = 'planted-token_0123456789'
const ACCEPT = `POST /v1/invites/${TOKEN}/accept`
const RESET = `POST /v1/password-resets/${TOKEN}`
const PASSWORD = 'correct horse battery'

const signedOut = () => refuse(401, 'not_signed_in')

function openInvite(accept: Handler, whoAmI: Handler = signedOut) {
  router.go(`/invite#${TOKEN}`)
  const api = fakeApi({ 'GET /v1/auth/me': whoAmI, [ACCEPT]: accept, 'POST /v1/auth/logout': empty })
  render(<InvitePage />)
  return api
}

async function createAccount() {
  await userEvent.type(await screen.findByLabelText('Your name'), 'Ada')
  await userEvent.type(screen.getByLabelText('Password'), PASSWORD)
  await userEvent.click(screen.getByRole('button', { name: 'Create account and join' }))
}

test('creates an account, and the token leaves the address', async () => {
  const api = openInvite(() => json({}))
  await createAccount()
  await waitFor(() => expect(router.path).toBe('/incidents'))
  expect(api.sent('POST', `/v1/invites/${TOKEN}/accept`)).toMatchObject([{ body: { name: 'Ada', password: PASSWORD } }])
})

test('the address has no token while the page is open, and the link works again after an error', async () => {
  const api = openInvite(() => refuse(400, 'invalid_request', 'password must have 12 to 128 characters', 'password'))
  await createAccount()
  expect(window.location.href).not.toContain(TOKEN)
  expect(await screen.findByText('Must have 12 to 128 characters')).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByLabelText('Password'))
  api.routes[ACCEPT] = () => json({})
  await userEvent.click(screen.getByRole('button', { name: 'Create account and join' }))
  await waitFor(() => expect(router.path).toBe('/incidents'))
})

test('joins with the account that is signed in', async () => {
  const api = openInvite(() => json({}), () => json(me()))
  await userEvent.click(await screen.findByRole('button', { name: 'Join as ada@example.com' }))
  await waitFor(() => expect(router.path).toBe('/incidents'))
  expect(api.sent('POST', `/v1/invites/${TOKEN}/accept`)).toMatchObject([{ body: {} }])
})

test('an email with an account signs in on the same page, and then joins', async () => {
  const api = openInvite(() => refuse(409, 'sign_in_required'))
  await createAccount()
  await screen.findByText(/This email already has an account\. Sign in to join\./)
  api.routes['POST /v1/auth/login'] = () => json({})
  api.routes['GET /v1/auth/me'] = () => json(me())
  api.routes[ACCEPT] = () => json({})
  await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
  await userEvent.type(screen.getByLabelText('Password'), `${PASSWORD}{Enter}`)
  await waitFor(() => expect(router.path).toBe('/incidents'))
  expect(api.sent('POST', `/v1/invites/${TOKEN}/accept`).at(-1)).toMatchObject({ body: {} })
})

test.each([
  ['another account', () => refuse(403, 'wrong_account'), /This invite is for another account than ada@example\.com/],
  ['an email without an account', () => refuse(400, 'invalid_request', 'name must have', 'name'), /This invite is for an email that has no account yet/],
])('an invite for %s offers to sign out, and still works afterwards', async (_, accept, message) => {
  const api = openInvite(accept, () => json(me()))
  await userEvent.click(await screen.findByRole('button', { name: 'Join as ada@example.com' }))
  await screen.findByText(message)
  await userEvent.click(screen.getByRole('button', { name: 'Sign out and go on' }))
  api.routes[ACCEPT] = () => json({})
  await createAccount()
  await waitFor(() => expect(router.path).toBe('/incidents'))
  expect(api.sent('POST', '/v1/auth/logout')).toHaveLength(1)
})

test('says that a link no longer works', async () => {
  openInvite(() => refuse(404, 'invalid_link'), () => json(me()))
  await userEvent.click(await screen.findByRole('button', { name: /Join as/ }))
  await screen.findByText('This link is not valid, or no longer works. Ask an admin for a new one.')
  expect(screen.queryByRole('button', { name: /Join as/ })).toBeNull()
})

test('a link without its token asks for the whole link', async () => {
  fakeApi({ 'GET /v1/auth/me': signedOut })
  render(<InvitePage />)
  await screen.findByText(/Open the whole link again/)
})

test('another link that is opened in the same tab replaces the first', async () => {
  const api = openInvite(() => refuse(404, 'invalid_link'), () => json(me()))
  await userEvent.click(await screen.findByRole('button', { name: /Join as/ }))
  await screen.findByText(/no longer works/)
  api.routes['POST /v1/invites/second/accept'] = () => json({})
  act(() => {
    window.location.hash = '#second'
  })
  await userEvent.click(await screen.findByRole('button', { name: /Join as/ }))
  await waitFor(() => expect(router.path).toBe('/incidents'))
})

test('a reset link sets the password and ends at the login', async () => {
  router.go(`/reset#${TOKEN}`)
  const api = fakeApi({ [RESET]: empty })
  render(<ResetPage />)
  await userEvent.type(await screen.findByLabelText('New password'), PASSWORD)
  expect(window.location.href).not.toContain(TOKEN)
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }))
  await screen.findByText(/Your password is changed\./)
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
  expect(api.sent('POST', `/v1/password-resets/${TOKEN}`)).toMatchObject([{ body: { password: PASSWORD } }])
})

test('a reset link that was used says so', async () => {
  router.go(`/reset#${TOKEN}`)
  fakeApi({ [RESET]: () => refuse(404, 'invalid_link') })
  render(<ResetPage />)
  await userEvent.type(await screen.findByLabelText('New password'), `${PASSWORD}{Enter}`)
  await screen.findByText('This link is not valid, or no longer works. Ask an admin for a new one.')
})

test('an invite goes on with the login if the session ends while it is open', async () => {
  const api = openInvite(() => refuse(409, 'sign_in_required'), () => json(me()))
  await userEvent.click(await screen.findByRole('button', { name: 'Join as ada@example.com' }))
  await screen.findByText(/This email already has an account\. Sign in to join\./)
  api.routes['POST /v1/auth/login'] = () => json({})
  api.routes[ACCEPT] = () => json({})
  await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
  await userEvent.type(screen.getByLabelText('Password'), `${PASSWORD}{Enter}`)
  await waitFor(() => expect(router.path).toBe('/incidents'))
})

test('signing out of a session that has ended goes on too', async () => {
  const api = openInvite(() => refuse(403, 'wrong_account'), () => json(me()))
  api.routes['POST /v1/auth/logout'] = signedOut
  await userEvent.click(await screen.findByRole('button', { name: 'Join as ada@example.com' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out and go on' }))
  await screen.findByLabelText('Your name')
})
