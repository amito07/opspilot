import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { Credentials } from '@/components/credentials'
import type { Credential } from '@/lib/types'
import { fakeApi, json, me } from './fake-api'
import { renderPage } from './page'

const ID = '01900000-0000-7000-8000-000000000011'
const ENVIRONMENTS = [
  { id: '01900000-0000-7000-8000-000000000021', name: 'production' },
  { id: '01900000-0000-7000-8000-000000000022', name: 'staging' },
]
const KEY = 'opk_0123456789abcdef_planted-secret'

const credential = (changes: Partial<Credential> = {}): Credential => ({
  id: '01900000-0000-7000-8000-000000000031',
  keyId: '0123456789abcdef',
  environment: ENVIRONMENTS[0]!,
  capabilities: ['logs', 'metrics'],
  status: 'active',
  createdAt: '2027-01-01T08:00:00.000Z',
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  ...changes,
})

function open(credentials: Credential[] = []) {
  const api = fakeApi({
    'GET /v1/auth/me': () => json(me('admin')),
    [`GET /v1/services/${ID}/credentials`]: () => json({ credentials }),
    [`GET /v1/services/${ID}/health`]: () => json({ environments: [] }),
    [`POST /v1/services/${ID}/credentials`]: () => {
      credentials.unshift(credential())
      return json({ ...credential(), key: KEY }, 201)
    },
  })
  renderPage(<Credentials serviceId={ID} environments={ENVIRONMENTS} />)
  return api
}

const dialog = () => within(screen.getByRole('dialog'))

async function createKey() {
  await userEvent.click(await screen.findByRole('button', { name: 'New credential' }))
  await userEvent.click(dialog().getByRole('button', { name: 'Create credential' }))
  return dialog().findByLabelText<HTMLInputElement>('Key')
}

test('asks for what the key may do', async () => {
  const api = open()
  await userEvent.click(await screen.findByRole('button', { name: 'New credential' }))
  await userEvent.selectOptions(dialog().getByLabelText('Environment'), 'staging')
  await userEvent.click(dialog().getByLabelText('Metrics'))
  await userEvent.selectOptions(dialog().getByLabelText('Expires'), 'After 90 days')
  await userEvent.click(dialog().getByRole('button', { name: 'Create credential' }))
  await dialog().findByLabelText('Key')
  expect(api.sent('POST', `/v1/services/${ID}/credentials`)).toMatchObject([
    { body: { environmentId: ENVIRONMENTS[1]!.id, capabilities: ['logs', 'deployments'], expiresInDays: 90 } },
  ])
})

test('sends no expiry for a key that stays, and needs at least one kind of data', async () => {
  const api = open()
  await userEvent.click(await screen.findByRole('button', { name: 'New credential' }))
  for (const name of ['Logs', 'Metrics', 'Deployments']) await userEvent.click(dialog().getByLabelText(name))
  await userEvent.click(dialog().getByRole('button', { name: 'Create credential' }))
  await dialog().findByText('Choose at least one')
  expect(api.sent('POST', `/v1/services/${ID}/credentials`)).toEqual([])
  await userEvent.click(dialog().getByLabelText('Logs'))
  await userEvent.click(dialog().getByRole('button', { name: 'Create credential' }))
  await dialog().findByLabelText('Key')
  expect(api.sent('POST', `/v1/services/${ID}/credentials`)[0]!.body).toEqual({
    environmentId: ENVIRONMENTS[0]!.id,
    capabilities: ['logs'],
  })
})

test('shows the key once, and keeps it nowhere', async () => {
  const user = userEvent.setup()
  const api = open()
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const key = await createKey()
  expect(key.value).toBe(KEY)
  expect(dialog().getByText(/You cannot see it again/)).toBeTruthy()
  await user.click(dialog().getByRole('button', { name: 'Copy' }))
  await dialog().findByText('Copied')
  expect(copied).toHaveBeenCalledWith(KEY)
  await user.click(dialog().getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  await screen.findByText('0123456789abcdef')
  const page = document.documentElement.outerHTML + [...document.querySelectorAll('input')].map(({ value }) => value).join()
  expect(page + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + window.location.href).not.toContain('planted-secret')
  expect(api.sent('POST', `/v1/services/${ID}/credentials`)).toHaveLength(1)
})

test('asks before it closes a key that was not copied, also with Escape', async () => {
  open()
  await createKey()
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  await dialog().findByText(/You have not copied it/)
  expect(dialog().getByLabelText('Key')).toBeTruthy()
  await userEvent.click(dialog().getByRole('button', { name: 'Close without copying' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

test('selects the key if it cannot be copied', async () => {
  const user = userEvent.setup()
  open()
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('not allowed'))
  const key = await createKey()
  await user.click(dialog().getByRole('button', { name: 'Copy' }))
  await dialog().findByText(/Press Ctrl\+C/)
  expect([key.selectionStart, key.selectionEnd]).toEqual([0, KEY.length])
  expect(document.activeElement).toBe(key)
})

test('revokes a key only after a confirmation', async () => {
  const credentials = [credential(), credential({ id: 'x', keyId: 'feedfeedfeedfeed', status: 'revoked' })]
  const api = open(credentials)
  const revoke = `/v1/credentials/${credential().id}/revoke`
  api.routes[`POST ${revoke}`] = () => {
    credentials[0] = credential({ status: 'revoked' })
    return json(credentials[0])
  }
  const buttons = await screen.findAllByRole('button', { name: /^Revoke/ })
  expect(buttons).toHaveLength(1)
  await userEvent.click(buttons[0]!)
  expect(dialog().getByText(/0123456789abcdef.*production/)).toBeTruthy()
  expect(dialog().getByText(/Whatever uses this key stops sending at once/)).toBeTruthy()
  expect(api.sent('POST', revoke)).toEqual([])
  await userEvent.click(dialog().getByRole('button', { name: 'Revoke the key' }))
  await waitFor(() => expect(screen.getAllByText('Revoked')).toHaveLength(2))
  expect(api.sent('POST', revoke)).toHaveLength(1)
})
