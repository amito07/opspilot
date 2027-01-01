'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { LoginForm } from '@/components/login-form'
import { request } from '@/lib/api'
import { safeNext } from '@/lib/next-path'
import type { Me } from '@/lib/types'

const never = () => () => {}

export default function LoginPage() {
  const router = useRouter()
  const params = useSearchParams()
  const wanted = params.get('next')
  const hasEnded = params.has('ended')
  // Once, because the address changes while the next page opens.
  const [next] = useState(() => safeNext(wanted))

  // The form waits for its scripts. Before, the browser would send it itself, and what was typed would be lost.
  const isReady = useSyncExternalStore(never, () => true, () => false)

  useEffect(() => {
    // Any failure leaves the form, which shows its own.
    request<Me>('GET', 'auth/me').then(
      () => router.replace(next),
      () => {},
    )
  }, [router, next])

  return (
    <main className="narrow">
      <h1>Sign in to OpsPilot</h1>
      {wanted !== null && <p>{hasEnded && 'Your session has ended. '}Sign in to go on.</p>}
      {isReady ? (
        <LoginForm
          done={() => {
            router.replace(next)
            return 'leaving'
          }}
        />
      ) : (
        <p>Loading…</p>
      )}
      <p className="hint">Forgot your password? Ask an admin of your organization for a reset link.</p>
    </main>
  )
}
