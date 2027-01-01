import { type SyntheticEvent, useRef, useState } from 'react'
import { ApiFailure } from './api'

/** What is wrong with a field. */
export interface Problem {
  field: string
  message: string
}

export interface Submission {
  /** `choice` is for several buttons that share one submission. */
  submit: (event?: SyntheticEvent, choice?: string) => Promise<void>
  busy: boolean
  failure: ApiFailure | null
}

// Within this time after a success, another submit is the rest of a double click.
const DOUBLE_MS = 500

/**
 * Sends a form at most once at a time. If `done` returns 'leaving', because it opens another page, the form stays
 * blocked until that page is there. What `check` finds is shown like a refusal by the API, and nothing is sent.
 */
export function useSubmit<T>(
  send: (choice?: string) => Promise<T>,
  done: (result: T) => void | 'leaving',
  check?: () => Problem | null,
): Submission {
  // Not the state, which a second click in the same moment would not see yet.
  const isSending = useRef(false)
  const succeededAt = useRef(-Infinity)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<ApiFailure | null>(null)

  async function submit(event?: SyntheticEvent, choice?: string): Promise<void> {
    event?.preventDefault()
    if (isSending.current || performance.now() - succeededAt.current < DOUBLE_MS) return
    const problem = check?.()
    if (problem) return setFailure(new ApiFailure('GET', 400, 'invalid_request', problem))
    isSending.current = true
    setBusy(true)
    setFailure(null)
    let isLeaving = false
    try {
      const result = await send(choice)
      succeededAt.current = performance.now()
      isLeaving = done(result) === 'leaving'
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
