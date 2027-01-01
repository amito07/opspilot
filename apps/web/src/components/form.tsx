'use client'

import { createContext, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, use, useEffect, useId, useRef } from 'react'
import { type ApiFailure, explain } from '@/lib/api'
import type { Submission } from '@/lib/use-submit'

const FailureContext = createContext<ApiFailure | null>(null)

/**
 * A form that shows why it was refused. `fields` are the names of its fields that show their own refusal. After a
 * refusal, the focus moves to what explains it.
 */
export function Form({
  form: { submit, busy, failure },
  fields = [],
  button,
  children,
  more,
  label,
}: {
  form: Submission
  fields?: string[]
  button: string
  children: ReactNode
  /** What stands next to the button. */
  more?: ReactNode
  label?: string
}) {
  const element = useRef<HTMLFormElement>(null)
  const isOnField = failure?.field != null && fields.includes(failure.field)
  useEffect(() => {
    if (isOnField) element.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus()
  }, [failure, isOnField])
  return (
    // The method only matters if a script fails: the browser would otherwise put the fields into the address.
    <form ref={element} method="post" onSubmit={submit} noValidate aria-label={label}>
      <FailureContext value={failure}>
        <Failure failure={isOnField ? null : failure} />
        {children}
        <div className="actions">
          <SubmitButton busy={busy}>{button}</SubmitButton>
          {more}
        </div>
      </FailureContext>
    </form>
  )
}

/** Takes the focus when it appears, so that it is not missed. */
export function Failure({ failure }: { failure: ApiFailure | null }) {
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (failure) element.current?.focus()
  }, [failure])
  return (
    <div ref={element} role="alert" tabIndex={-1} className={failure ? 'failure' : undefined}>
      {failure && <p>{explain(failure)}</p>}
    </div>
  )
}

/** Stays reachable while it is busy, because a disabled button would lose the focus. */
export function SubmitButton({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <button type="submit" className="primary" aria-disabled={busy}>
      {children}
      {busy && '…'}
    </button>
  )
}

interface Described {
  label: string
  name: string
  hint?: ReactNode
  /** Found before sending. The API's refusal of this field is shown without it. */
  error?: string | null
}

function useDescription({ name, hint, error }: Omit<Described, 'label'>) {
  const id = useId()
  const failure = use(FailureContext)
  const problem = error ?? (failure?.field === name ? explain(failure) : null)
  const describedBy = [hint && `${id}-hint`, problem && `${id}-error`].filter(Boolean).join(' ') || undefined
  return {
    id,
    control: { id, name, 'aria-invalid': problem ? true : undefined, 'aria-describedby': describedBy },
    notes: (
      <>
        {hint && (
          <p id={`${id}-hint`} className="hint">
            {hint}
          </p>
        )}
        {problem && (
          <p id={`${id}-error`} className="error">
            {problem}
          </p>
        )}
      </>
    ),
  }
}

export function Field({
  label,
  hint,
  error,
  name,
  action,
  ...input
}: Described & { action?: ReactNode } & Omit<InputHTMLAttributes<HTMLInputElement>, 'name' | 'id'>) {
  const { id, control, notes } = useDescription({ name, hint, error })
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="control">
        <input {...input} {...control} />
        {action}
      </div>
      {notes}
    </div>
  )
}

export function TextField({
  label,
  hint,
  error,
  name,
  ...input
}: Described & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'name' | 'id'>) {
  const { id, control, notes } = useDescription({ name, hint, error })
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea rows={3} {...input} {...control} />
      {notes}
    </div>
  )
}

export interface Option {
  value: string
  label: string
}

/** With a `prompt`, nothing is chosen at first. */
export function SelectField({
  label,
  hint,
  error,
  name,
  options,
  prompt,
  ...select
}: Described & { options: Option[]; prompt?: string } & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'name' | 'id'>) {
  const { id, control, notes } = useDescription({ name, hint, error })
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select {...select} {...control}>
        {prompt && <option value="">{prompt}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {notes}
    </div>
  )
}
