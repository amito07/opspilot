'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { LoginForm } from '@/components/login-form'
import { request } from '@/lib/api'
import { safeNext } from '@/lib/next-path'
import type { Me } from '@/lib/types'

export default function LoginPage() {
  const router = useRouter()
  const wanted = useSearchParams().get('next')
  // Once, because the address changes while the next page opens.
  const [next] = useState(() => safeNext(wanted))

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
      {wanted !== null && <p>Sign in to go on.</p>}
      <LoginForm
        done={() => {
          router.replace(next)
          return 'leaving'
        }}
      />
      <p className="hint">Forgot your password? Ask an admin of your organization for a reset link.</p>
    </main>
  )
}
