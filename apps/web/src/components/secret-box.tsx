'use client'

import { type ReactNode, useId, useRef, useState } from 'react'
import { Dialog } from './dialog'

/** Shows a key or link that the API gives only once. It must be held only in the state that shows this box. */
export function SecretBox({
  title,
  label,
  value,
  children,
  onClose,
}: {
  title: string
  label: string
  value: string
  children?: ReactNode
  onClose: () => void
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [state, setState] = useState<'new' | 'copied' | 'by hand'>('new')
  const [isAsking, setAsking] = useState(false)

  async function copy() {
    setAsking(false)
    try {
      await navigator.clipboard.writeText(value)
      setState('copied')
    } catch {
      // Not allowed, or not there without https.
      input.current?.focus()
      input.current?.select()
      setState('by hand')
    }
  }

  return (
    <Dialog title={title} onClose={() => (state === 'new' ? setAsking(true) : onClose())}>
      {children}
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <div className="control">
          <input ref={input} id={id} value={value} readOnly autoComplete="off" spellCheck={false} />
          <button type="button" className="primary" onClick={() => void copy()}>
            Copy
          </button>
        </div>
        <p className="hint">You cannot see it again after you close this.</p>
      </div>
      <p role="status">
        {state === 'copied' && 'Copied'}
        {state === 'by hand' && 'It could not be copied for you. Press Ctrl+C, or Command+C on a Mac.'}
      </p>
      <div role="alert" className={isAsking ? 'warning' : undefined}>
        {isAsking && <p>You have not copied it, and you cannot see it again.</p>}
      </div>
      <div className="actions">
        {isAsking ? (
          <button type="button" className="danger" onClick={onClose}>
            Close without copying
          </button>
        ) : (
          <button type="button" onClick={() => (state === 'new' ? setAsking(true) : onClose())}>
            Close
          </button>
        )}
      </div>
    </Dialog>
  )
}
