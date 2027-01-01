import { type SyntheticEvent, useRef, useState } from 'react'
import { ApiFailure } from './api'

export interface Submission {
  submit: (event?: SyntheticEvent) => Promise<void>
  busy: boolean
  failure: ApiFailure | null
}

/**
 * Sends a form at most once at a time. If `done` returns 'leaving', because it opens another page, the form stays
 * blocked until that page is there.
 */
export function useSubmit<T>(send: () => Promise<T>, done: (result: T) => void | 'leaving'): Submission {
  // Not the state, which a second click in the same moment would not see yet.
  const isSending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<ApiFailure | null>(null)

  async function submit(event?: SyntheticEvent): Promise<void> {
    event?.preventDefault()
    if (isSending.current) return
    isSending.current = true
    setBusy(true)
    setFailure(null)
    let isLeaving = false
    try {
      isLeaving = done(await send()) === 'leaving'
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      setFailure(error)
    } finally {
      if (!isLeaving) {
        isSending.current = false
        setBusy(false)
      }
    }
  }
  return { submit, busy, failure }
}
