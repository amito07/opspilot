import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Frame } from '@/components/frame'
import { SessionProvider } from '@/lib/session'

/** A page as somebody who is signed in sees it. */
export function renderPage(page: ReactNode) {
  return render(
    <SessionProvider>
      <Frame>{page}</Frame>
    </SessionProvider>,
  )
}
