import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'
import { router } from './router'

vi.mock('next/navigation', async () => (await import('./router')).navigation)
vi.mock('next/link', async () => (await import('./router')).link)

if (typeof window !== 'undefined') {
  // jsdom has the element, but it may lack what opens and closes it.
  const dialog = HTMLDialogElement.prototype
  if (!('showModal' in dialog)) {
    Object.assign(dialog, {
      showModal(this: HTMLDialogElement) {
        this.open = true
      },
      close(this: HTMLDialogElement) {
        this.open = false
        this.dispatchEvent(new Event('close'))
      },
    })
  }
}

afterEach(() => {
  if (typeof window === 'undefined') return
  cleanup()
  router.reset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
