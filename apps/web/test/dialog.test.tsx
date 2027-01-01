import { act, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { SecretBox } from '@/components/secret-box'

test('a key stays on the screen when the browser closes the dialog by itself', async () => {
  const onClose = vi.fn()
  const { unmount } = render(<SecretBox title="The key" label="Key" value="planted" onClose={onClose} />)
  const dialog = screen.getByRole<HTMLDialogElement>('dialog')
  // Browsers do this when Escape is pressed a few times.
  act(() => dialog.close())
  await waitFor(() => expect(dialog.open).toBe(true))
  await screen.findByRole('button', { name: 'Close without copying' })
  expect(onClose).not.toHaveBeenCalled()
  unmount()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(dialog.open).toBe(false)
})
