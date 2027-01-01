'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { DeadLink } from '@/components/dead-link'
import { Field, Form } from '@/components/form'
import { LoginForm } from '@/components/login-form'
import { NewPasswordField } from '@/components/new-password'
import { ApiFailure, explain, request } from '@/lib/api'
import { useLinkToken } from '@/lib/link-token'
import type { Me } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

export default function InvitePage() {
  const token = useLinkToken()
  return (
    <main className="narrow">
      <h1>Join an organization</h1>
      {token === undefined ? <p>Loading…</p> : token === null ? <DeadLink isMissing /> : <Invite key={token} token={token} />}
    </main>
  )
}

function accept(token: string, body: object): Promise<void> {
  return request('POST', `invites/${encodeURIComponent(token)}/accept`, body)
}

function Invite({ token }: { token: string }) {
  // Undefined until it is known, and null for nobody.
  const [me, setMe] = useState<Me | null>()
  const [needsLogin, setNeedsLogin] = useState(false)
  const [failure, setFailure] = useState<ApiFailure | null>(null)
  const router = useRouter()

  const open = () => {
    router.replace('/incidents')
    return 'leaving' as const
  }

  useEffect(() => {
    request<Me>('GET', 'auth/me').then(setMe, (error: unknown) => {
      if (error instanceof ApiFailure && error.code !== 'not_signed_in') setFailure(error)
      setMe(null)
    })
  }, [])

  const join = useSubmit(async () => {
    setFailure(null)
    try {
      await accept(token, {})
      return true
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      if (error.code === 'sign_in_required') {
        // The session has ended since this page was opened.
        setMe(null)
        setNeedsLogin(true)
      } else setFailure(error)
      return false
    }
  }, (hasJoined) => (hasJoined ? open() : undefined))

  const signOut = useSubmit(
    async () => {
      try {
        await request('POST', 'auth/logout')
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== 'not_signed_in') throw error
      }
    },
    () => {
      setFailure(null)
      setNeedsLogin(false)
      setMe(null)
    },
  )

  if (failure?.code === 'invalid_link') return <DeadLink />
  if (me === undefined) return <p>Loading…</p>
  if (me) {
    const isForAnother = failure?.code === 'wrong_account'
    // The API asks for a name only if the email of the invite has no account.
    const isForNew = failure?.field === 'name'
    return (
      <>
        <div role="alert" className={failure ? 'failure' : undefined}>
          {isForAnother && <p>This invite is for another account than {me.user.email}.</p>}
          {isForNew && <p>This invite is for an email that has no account yet, and you are signed in as {me.user.email}.</p>}
          {failure?.code === 'already_member' && (
            <p>
              You are already in this organization. <Link href="/incidents">Go to the incidents</Link>
            </p>
          )}
          {failure && !isForAnother && !isForNew && failure.code !== 'already_member' && <p>{explain(failure)}</p>}
        </div>
        {isForAnother || isForNew ? (
          <Form form={signOut} button="Sign out and go on">
            <p>Sign out first. This invite still works afterwards.</p>
          </Form>
        ) : (
          <Form form={join} button={`Join as ${me.user.email}`}>
            <p>You are signed in. Your account stays the same.</p>
          </Form>
        )}
      </>
    )
  }
  if (needsLogin) {
    return (
      <>
        <p role="status">This email already has an account. Sign in to join.</p>
        <LoginForm
          button="Sign in and join"
          done={(signedIn) => {
            setMe(signedIn)
            void join.submit()
          }}
        />
      </>
    )
  }
  return <NewAccount token={token} done={open} dead={setFailure} needsLogin={() => setNeedsLogin(true)} />
}

function NewAccount({
  token,
  done,
  dead,
  needsLogin,
}: {
  token: string
  done: () => 'leaving'
  dead: (failure: ApiFailure) => void
  needsLogin: () => void
}) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const form = useSubmit(async () => {
    try {
      await accept(token, { name, password })
      return true
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      if (error.code === 'sign_in_required') needsLogin()
      else if (error.code === 'invalid_link') dead(error)
      else throw error
      return false
    }
  }, (hasJoined) => (hasJoined ? done() : undefined))
  return (
    <>
      <p>Create your account to join.</p>
      <Form
        form={form}
        fields={['name', 'password']}
        button="Create account and join"
        more={
          <button type="button" className="quiet" onClick={needsLogin}>
            I have an account
          </button>
        }
      >
        <Field
          label="Your name"
          name="name"
          autoComplete="name"
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <NewPasswordField label="Password" name="password" value={password} onChange={setPassword} />
      </Form>
    </>
  )
}
