'use client'

import { useState } from 'react'
import { Field } from './form'

/** Typed once, and can be shown instead. */
export function NewPasswordField({
  label,
  name,
  value,
  onChange,
}: {
  label: string
  name: string
  value: string
  onChange: (value: string) => void
}) {
  const [isShown, setShown] = useState(false)
  return (
    <Field
      label={label}
      name={name}
      type={isShown ? 'text' : 'password'}
      autoComplete="new-password"
      spellCheck={false}
      required
      hint="12 to 128 characters"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      action={
        <button type="button" aria-label={isShown ? 'Hide password' : 'Show password'} onClick={() => setShown(!isShown)}>
          {isShown ? 'Hide' : 'Show'}
        </button>
      }
    />
  )
}
