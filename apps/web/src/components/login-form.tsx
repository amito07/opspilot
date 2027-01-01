'use client'

import { useState } from 'react'
import { ApiFailure, request } from '@/lib/api'
import type { Me } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'
import { Field, Form } from './form'

/** Signs in and gives who that is. */
export function LoginForm({ done, button = 'Sign in' }: { done: (me: Me) => void | 'leaving'; button?: string }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [isCookieLost, setCookieLost] = useState(false)

  const form = useSubmit(
    async () => {
      setCookieLost(false)
      await request('POST', 'auth/login', { email, password })
      try {
        return await request<Me>('GET', 'auth/me')
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'not_signed_in') return null
        throw error
      }
    },
    (me) => {
      if (me) return done(me)
      setCookieLost(true)
    },
  )

  return (
    <>
      <div role="alert" className={isCookieLost ? 'failure' : undefined}>
        {isCookieLost && (
          <p>Your browser did not keep the sign-in. Use Chrome, Edge or Firefox, or open OpsPilot over https.</p>
        )}
      </div>
      <Form form={form} fields={['email']} button={button}>
        <Field
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Form>
    </>
  )
}
