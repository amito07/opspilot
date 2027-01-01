import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test } from 'vitest'
import ServicesPage from '@/app/(signed-in)/services/page'
import ServicePage from '@/app/(signed-in)/services/[id]/page'
import type { Role, Service, ServiceHealth } from '@/lib/types'
import { fakeApi, type Handler, json, me, refuse } from './fake-api'
import { renderPage } from './page'
import { router } from './router'

const ID = '01900000-0000-7000-8000-000000000011'
const STOCK = { id: '01900000-0000-7000-8000-000000000012', name: 'stock' }
const PRODUCTION = { id: '01900000-0000-7000-8000-000000000021', name: 'production' }

const service = (changes: Partial<Service> = {}): Service => ({
  id: ID,
  name: 'shop',
  createdAt: '2027-01-01T08:00:00.000Z',
  attributes: [],
  environments: [PRODUCTION],
  dependsOn: [],
  usedBy: [],
  ...changes,
})
const health = (changes: Partial<ServiceHealth['environments'][number]> = {}): ServiceHealth => ({
  environments: [{ ...PRODUCTION, activeCredentials: 0, lastContactAt: null, rejections: [], ...changes }],
})

function open(role: Role, routes: Record<string, Handler> = {}) {
  router.setParams({ id: ID })
  return fakeApi({
    'GET /v1/auth/me': () => json(me(role)),
    'GET /v1/services': () => json({ services: [service(), service({ ...STOCK, environments: [] })] }),
    [`GET /v1/services/${ID}`]: () => json(service()),
    [`GET /v1/services/${ID}/health`]: () => json(health()),
    [`GET /v1/services/${STOCK.id}/health`]: () => json({ environments: [] }),
    [`GET /v1/services/${ID}/credentials`]: () => json({ credentials: [] }),
    ...routes,
  })
}

const button = (name: string) => screen.queryByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))

test('an empty organization says what comes first, depending on the role', async () => {
  const none = { 'GET /v1/services': () => json({ services: [] }) }
  open('admin', none)
  const { unmount } = renderPage(<ServicesPage />)
  await screen.findByText(/Create the first one/)
  expect(button('New service')).toBeTruthy()
  unmount()

  open('viewer', none)
  renderPage(<ServicesPage />)
  await screen.findByText(/Ask an admin to create the first one/)
  expect(button('New service')).toBeNull()
})

test('lists the services with their last contact', async () => {
  open('viewer', { [`GET /v1/services/${ID}/health`]: () => json(health({ lastContactAt: '2027-01-01T09:58:00.000Z' })) })
  renderPage(<ServicesPage />)
  const link = await screen.findByRole('link', { name: 'shop' })
  expect(link.getAttribute('href')).toBe(`/services/${ID}`)
  await screen.findByText('2027-01-01 09:58 UTC')
  expect(screen.getByText(/Nothing received yet/)).toBeTruthy()
})

test('creates a service and opens it', async () => {
  const api = open('admin', { 'POST /v1/services': () => refuse(409, 'name_taken', 'That name is already in use') })
  renderPage(<ServicesPage />)
  await userEvent.click(await screen.findByRole('button', { name: 'New service' }))
  const name = dialog().getByLabelText('Name')
  await userEvent.type(name, 'shop')
  await userEvent.clear(dialog().getByLabelText('Environments'))
  await userEvent.type(dialog().getByLabelText('Environments'), 'production, staging')
  await userEvent.click(dialog().getByRole('button', { name: 'Create service' }))
  await dialog().findByText('That name is already in use')
  expect(document.activeElement).toBe(name)
  // The refusal must not take the focus back while the person goes on typing.
  await userEvent.type(dialog().getByLabelText('Environments'), ',dev')
  expect(dialog().getByLabelText<HTMLInputElement>('Environments').value).toBe('production, staging,dev')

  api.routes['POST /v1/services'] = () => json(service(), 201)
  await userEvent.click(dialog().getByRole('button', { name: 'Create service' }))
  await waitFor(() => expect(router.path).toBe(`/services/${ID}`))
  expect(api.sent('POST', '/v1/services').at(-1)!.body).toEqual({ name: 'shop', environments: ['production', 'staging', 'dev'] })
})

test('shows a viewer everything but the changes, and asks for no credentials', async () => {
  const seen = { count: 3, firstSeenAt: '2027-01-01T09:00:00.000Z', lastSeenAt: '2027-01-01T09:30:00.000Z' }
  const api = open('viewer', {
    [`GET /v1/services/${ID}`]: () => json(service({ dependsOn: [STOCK], attributes: ['tenant.plan'] })),
    [`GET /v1/services/${ID}/health`]: () =>
      json(
        health({
          activeCredentials: 2,
          lastContactAt: '2027-01-01T09:58:00.000Z',
          rejections: [
            { source: 'logs', reason: 'invalid_severity', field: 'severity', ...seen },
            { source: 'metrics', reason: 'from_the_future' as 'invalid_severity', field: null, ...seen },
          ],
        }),
      ),
  })
  renderPage(<ServicePage />)
  await screen.findByText('2027-01-01 09:58 UTC')
  expect(screen.getByText(/The severity is not one that OpsPilot knows/)).toBeTruthy()
  expect(screen.getByText(/from_the_future/)).toBeTruthy()
  expect(screen.getByText('tenant.plan')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'stock' }).getAttribute('href')).toBe(`/services/${STOCK.id}`)
  for (const name of ['Rename', 'Add environment', 'New credential', 'Change']) expect(button(name)).toBeNull()
  expect(api.sent('GET', `/v1/services/${ID}/credentials`)).toEqual([])
})

test('tells an admin how to connect a service that has no credential', async () => {
  open('admin')
  renderPage(<ServicePage />)
  await screen.findByText(/Create a credential, so that this service can send/)
})

test('changes which services this one calls', async () => {
  const api = open('admin', { [`PUT /v1/services/${ID}/dependencies`]: () => json(service({ dependsOn: [STOCK] })) })
  renderPage(<ServicePage />)
  await userEvent.click(await screen.findByRole('button', { name: 'Change the services that it calls' }))
  expect(dialog().queryByLabelText('shop')).toBeNull()
  await userEvent.click(await dialog().findByLabelText('stock'))
  await userEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.sent('PUT', `/v1/services/${ID}/dependencies`)).toMatchObject([{ body: { dependsOn: [STOCK.id] } }])
  expect(screen.getByRole('link', { name: 'stock' })).toBeTruthy()
})

test('changes the attributes, one on each line', async () => {
  const api = open('admin', { [`PUT /v1/services/${ID}/attributes`]: () => json(service({ attributes: ['a.b', 'c.d'] })) })
  renderPage(<ServicePage />)
  await userEvent.click(await screen.findByRole('button', { name: 'Change the extra attributes' }))
  await userEvent.type(dialog().getByLabelText('Attributes'), 'a.b{Enter}{Enter} c.d ')
  await userEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await screen.findByText('a.b')
  expect(api.sent('PUT', `/v1/services/${ID}/attributes`)).toMatchObject([{ body: { attributes: ['a.b', 'c.d'] } }])
})

test('renames a service and adds an environment', async () => {
  const api = open('admin', {
    [`PATCH /v1/services/${ID}`]: () => json(service({ name: 'store' })),
    [`POST /v1/services/${ID}/environments`]: () => refuse(409, 'name_taken', 'That name is already in use'),
  })
  renderPage(<ServicePage />)
  await userEvent.click(await screen.findByRole('button', { name: 'Rename' }))
  await userEvent.clear(dialog().getByLabelText('Name'))
  await userEvent.type(dialog().getByLabelText('Name'), 'store{Enter}')
  await screen.findByRole('heading', { level: 1, name: 'store' })
  expect(api.sent('PATCH', `/v1/services/${ID}`)).toMatchObject([{ body: { name: 'store' } }])
  await userEvent.click(screen.getByRole('button', { name: 'Add environment' }))
  await userEvent.type(dialog().getByLabelText('Name'), 'production{Enter}')
  await dialog().findByText('That name is already in use')
})

test('a service of another organization is not shown', async () => {
  open('viewer', { [`GET /v1/services/${ID}`]: () => refuse(404, 'not_found', 'Not found') })
  renderPage(<ServicePage />)
  await screen.findByText('This does not exist, or not in this organization.')
})

test('tells a viewer who can connect a service that has no credential', async () => {
  open('viewer')
  renderPage(<ServicePage />)
  await screen.findByText('Nothing can arrive without a credential. Ask an admin of your organization to create one.')
})
