'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { DeadLink } from '@/components/dead-link'
import { Form } from '@/components/form'
import { LoginForm } from '@/components/login-form'
import { NewPasswordField } from '@/components/new-password'
import { request } from '@/lib/api'
import { useLinkToken } from '@/lib/link-token'
import { useSubmit } from '@/lib/use-submit'

export default function ResetPage() {
  const token = useLinkToken()
  return (
    <main className="narrow">
      <h1>Choose a new password</h1>
      {token === undefined ? <p>Loading…</p> : token === null ? <DeadLink isMissing /> : <Reset key={token} token={token} />}
    </main>
  )
}

function Reset({ token }: { token: string }) {
  const router = useRouter()
  const [password, setPassword] = useState('')
  const [isDone, setDone] = useState(false)
  const form = useSubmit(
    () => request('POST', `password-resets/${encodeURIComponent(token)}`, { password }),
    () => setDone(true),
  )

  if (isDone) {
    return (
      <>
        <p role="status">Your password is changed. Sign in with the new one.</p>
        <LoginForm
          done={() => {
            router.replace('/incidents')
            return 'leaving'
          }}
        />
      </>
    )
  }
  if (form.failure?.code === 'invalid_link') return <DeadLink />
  return (
    <Form form={form} fields={['password']} button="Change password">
      <p>This signs you out everywhere.</p>
      <NewPasswordField label="New password" name="password" value={password} onChange={setPassword} />
    </Form>
  )
}
