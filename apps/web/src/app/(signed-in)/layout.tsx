import type { ReactNode } from 'react'
import { Frame } from '@/components/frame'
import { SessionProvider } from '@/lib/session'

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <Frame>{children}</Frame>
    </SessionProvider>
  )
}
