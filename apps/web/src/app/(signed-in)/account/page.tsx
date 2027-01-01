'use client'

import { useState } from 'react'
import { Field, Form } from '@/components/form'
import { NewPasswordField } from '@/components/new-password'
import { request } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useSubmit } from '@/lib/use-submit'

export default function AccountPage() {
  const { me, announce } = useSession()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const form = useSubmit(
    () => request('PUT', 'auth/password', { currentPassword, newPassword }),
    () => {
      setCurrentPassword('')
      setNewPassword('')
      announce('Your password is changed. Other browsers were signed out.')
    },
  )

  return (
    <>
      <h1>Your account</h1>
      <section className="card">
        <dl className="facts">
          <dt>Name</dt>
          <dd>{me.user.name}</dd>
          <dt>Email</dt>
          <dd>{me.user.email}</dd>
          {me.organizations.map(({ id, name, role }) => (
            <div key={id} className="pair">
              <dt>Organization</dt>
              <dd>
                {name} ({role})
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="card">
        <h2>Change your password</h2>
        <Form form={form} fields={['currentPassword', 'newPassword']} button="Change password">
          {/* So that a password manager knows which account this is. */}
          <input type="text" name="username" autoComplete="username" value={me.user.email} readOnly hidden />
          <Field
            label="Current password"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
          <NewPasswordField label="New password" name="newPassword" value={newPassword} onChange={setNewPassword} />
        </Form>
      </section>
    </>
  )
}
