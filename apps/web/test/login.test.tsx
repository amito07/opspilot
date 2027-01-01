import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToString } from 'react-dom/server'
import { expect, test } from 'vitest'
import LoginPage from '@/app/(public)/login/page'
import { broken, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { router } from './router'

const signedOut = () => refuse(401, 'not_signed_in')

async function signIn(login: Handler, afterwards: Handler = () => json(me())) {
  const api = fakeApi({
    'GET /v1/auth/me': signedOut,
    'POST /v1/auth/login': (call) => {
      api.routes['GET /v1/auth/me'] = afterwards
      return login(call)
    },
  })
  render(<LoginPage />)
  await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
  await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery{Enter}')
  return api
}

test('signs in and goes on to the page that was asked for', async () => {
  router.go('/login?next=%2Fincidents%2F1')
  const api = await signIn(() => json({}))
  await waitFor(() => expect(router.path).toBe('/incidents/1'))
  expect(api.sent('POST', '/v1/auth/login')).toMatchObject([{ body: { email: 'ada@example.com', password: 'correct horse battery' } }])
})

test('does not go to another site', async () => {
  router.go('/login?next=%2F%2Fevil.example')
  await signIn(() => json({}))
  await waitFor(() => expect(router.path).toBe('/incidents'))
})

test('says when the email or password is wrong, and moves there', async () => {
  await signIn(() => refuse(401, 'invalid_login', 'The email or password is wrong'), signedOut)
  const alert = (await screen.findByText('The email or password is wrong')).closest('[role=alert]')
  await waitFor(() => expect(document.activeElement).toBe(alert))
  expect(router.path).toBe('/')
})

test('says how long to wait', async () => {
  await signIn(() => refuse(429, 'too_many_attempts', 'Too many', undefined, { 'Retry-After': '600' }))
  await screen.findByText(/10 minutes/)
})

test('explains a browser that does not keep the cookie', async () => {
  await signIn(() => json({}), signedOut)
  await screen.findByText(
    'Your browser did not keep the sign-in. Use Chrome, Edge or Firefox, or open OpsPilot over https.',
  )
})

test('explains a wrong address', async () => {
  await signIn(() => refuse(403, 'origin_not_allowed'))
  await screen.findByText(/Open OpsPilot at its configured address/)
})

test('somebody who is signed in goes straight on', async () => {
  fakeApi({ 'GET /v1/auth/me': () => json(me()) })
  render(<LoginPage />)
  await waitFor(() => expect(router.path).toBe('/incidents'))
})

test('the page has no form before its scripts run, and no form ever puts a password in the address', async () => {
  // The browser would send such a form itself, and lose what was typed early.
  expect(renderToString(<LoginPage />)).not.toContain('<input')
  fakeApi({ 'GET /v1/auth/me': signedOut })
  render(<LoginPage />)
  expect((await screen.findByLabelText('Password')).closest('form')!.method).toBe('post')
})

test('without an answer, a login says nothing about saving', async () => {
  await signIn(broken)
  await screen.findByText('OpsPilot does not answer. Try again in a moment.')
})

test('says when a session has ended', async () => {
  router.go('/login?next=%2Fincidents&ended=1')
  fakeApi({ 'GET /v1/auth/me': signedOut })
  render(<LoginPage />)
  await screen.findByText('Your session has ended. Sign in to go on.')
})
