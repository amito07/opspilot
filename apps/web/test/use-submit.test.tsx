import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { Failure, SubmitButton } from '@/components/form'
import { request } from '@/lib/api'
import { useSubmit } from '@/lib/use-submit'
import { broken, fakeApi, json, refuse } from './fake-api'

function Form({ done }: { done: (result: unknown) => void | 'leaving' }) {
  const { submit, busy, failure } = useSubmit(() => request('POST', 'things', {}), done)
  return (
    <form onSubmit={submit} aria-label="form">
      <Failure failure={failure} />
      <SubmitButton busy={busy}>Save</SubmitButton>
    </form>
  )
}

test('two submits at the same moment send once', async () => {
  const api = fakeApi({ 'POST /v1/things': () => json({ id: 1 }) })
  const done = vi.fn()
  render(<Form done={done} />)
  const form = screen.getByRole('form')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await waitFor(() => expect(done).toHaveBeenCalledWith({ id: 1 }))
  expect(api.calls).toHaveLength(1)
})

test('can be sent again after a failure', async () => {
  const api = fakeApi({ 'POST /v1/things': () => refuse(409, 'name_taken', 'That name is already in use') })
  const done = vi.fn()
  render(<Form done={done} />)
  fireEvent.submit(screen.getByRole('form'))
  const alert = await screen.findByText('That name is already in use')
  await waitFor(() => expect(alert.closest('[role=alert]')).toBe(document.activeElement))
  api.routes['POST /v1/things'] = () => json({ id: 2 })
  fireEvent.submit(screen.getByRole('form'))
  await waitFor(() => expect(done).toHaveBeenCalledWith({ id: 2 }))
  expect(screen.queryByText('That name is already in use')).toBeNull()
})

test('a lost answer may have been saved', async () => {
  fakeApi({ 'POST /v1/things': broken })
  render(<Form done={() => {}} />)
  fireEvent.submit(screen.getByRole('form'))
  await screen.findByText(/This may have been saved\. Check before you send it again\./)
})

test('stays blocked while the next page opens', async () => {
  const api = fakeApi({ 'POST /v1/things': () => json({ id: 1 }) })
  const done = vi.fn(() => 'leaving' as const)
  render(<Form done={done} />)
  fireEvent.submit(screen.getByRole('form'))
  await waitFor(() => expect(done).toHaveBeenCalled())
  fireEvent.submit(screen.getByRole('form'))
  expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('true')
  expect(api.calls).toHaveLength(1)
})
