import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import AccountPage from '@/app/(signed-in)/account/page'
import { SessionProvider } from '@/lib/session'
import { empty, fakeApi, type Handler, json, me, refuse } from './fake-api'

async function change(answer: Handler) {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'PUT /v1/auth/password': answer })
  render(
    <SessionProvider>
      <AccountPage />
    </SessionProvider>,
  )
  await userEvent.type(await screen.findByLabelText('Current password'), 'old password 123')
  await userEvent.type(screen.getByLabelText('New password'), 'new password 123')
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }))
  return api
}

test('changes the password and empties the form', async () => {
  const api = await change(empty)
  await screen.findByText('Your password is changed. Other browsers were signed out.')
  expect(api.sent('PUT', '/v1/auth/password')).toMatchObject([
    { body: { currentPassword: 'old password 123', newPassword: 'new password 123' } },
  ])
  expect(screen.getByLabelText<HTMLInputElement>('Current password').value).toBe('')
  expect(screen.getByLabelText<HTMLInputElement>('New password').value).toBe('')
})

test('a wrong current password belongs to its field', async () => {
  await change(() => refuse(403, 'wrong_password', 'The current password is wrong', 'currentPassword'))
  const field = screen.getByLabelText('Current password')
  await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
  expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe('The current password is wrong')
  expect(document.activeElement).toBe(field)
})

test('a password can be shown while it is typed', async () => {
  await change(empty)
  const field = screen.getByLabelText('New password')
  expect(field.getAttribute('type')).toBe('password')
  await userEvent.click(screen.getByRole('button', { name: 'Show password' }))
  expect(field.getAttribute('type')).toBe('text')
})

test('a second Enter right after the change is not a new try', async () => {
  const api = await change(empty)
  await screen.findByText('Your password is changed. Other browsers were signed out.')
  api.routes['PUT /v1/auth/password'] = () => refuse(403, 'wrong_password', 'The current password is wrong', 'currentPassword')
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }))
  expect(api.sent('PUT', '/v1/auth/password')).toHaveLength(1)
})
