'use client'

import { useRef, useState } from 'react'
import { ApiFailure, request } from '@/lib/api'
import { describeFailure, describeStep, investigationStatus, isRunning } from '@/lib/investigations'
import { useSession } from '@/lib/session'
import type { Investigation, Steps } from '@/lib/types'
import { Confirmation } from './dialog'

const LOOKS: Record<string, string> = { queued: 'warn', running: 'warn', completed: 'good', failed: 'bad' }

/** How far an investigation is, with what it did. */
export function Progress({
  investigation: { id, status, errorCode },
  steps: { attempt, steps },
  isOld,
  reload,
}: {
  investigation: Investigation
  steps: Steps
  /** Whether the last request failed. */
  isOld: boolean
  reload: () => Promise<void>
}) {
  const { can, announce } = useSession()
  const [isAsking, setAsking] = useState(false)
  const shownStatus = useRef<HTMLSpanElement>(null)
  const list = (
    <ol className="steps">
      {steps.map((step) => (
        <li key={step.position}>{describeStep(step)}</li>
      ))}
    </ol>
  )
  return (
    <section className="card">
      {/* Only this is read out, and not each step. */}
      <div role="status">
        <p>
          <span ref={shownStatus} tabIndex={-1} className={`tag ${LOOKS[status] ?? 'plain'}`}>{investigationStatus(status)}</span>
        </p>
        {status === 'queued' && !errorCode && <p>Waiting for the AI engine. It works on one investigation at a time.</p>}
        {status === 'queued' && errorCode && (
          <p>
            Attempt {attempt ?? 1} failed: {describeFailure(errorCode)} It is tried again by itself.
          </p>
        )}
        {status === 'running' && <p>The AI engine is working on it. You can leave this page and come back.</p>}
        {status === 'failed' && <p>{describeFailure(errorCode)}</p>}
        {status === 'cancelled' && <p>Nothing of it was saved.</p>}
        {isOld && isRunning(status) && <p>Not up to date. Trying again…</p>}
      </div>
      {steps.length > 0 &&
        (isRunning(status) ? (
          list
        ) : (
          <details>
            <summary>What it did</summary>
            {list}
          </details>
        ))}
      {isRunning(status) && can('engineer') && (
        <div className="actions">
          <button type="button" className="danger" onClick={() => setAsking(true)}>
            Cancel the investigation
          </button>
        </div>
      )}
      {isAsking && (
        <Confirmation
          title="Cancel this investigation?"
          button="Stop it"
          send={async () => {
            try {
              await request('POST', `investigations/${id}/cancel`, {})
            } catch (failure) {
              if (!(failure instanceof ApiFailure) || failure.code !== 'investigation_finished') throw failure
              announce('It had already finished.')
            }
          }}
          done={() => {
            setAsking(false)
            // The button that had the focus is gone.
            void reload().then(() => shownStatus.current?.focus())
          }}
          onClose={() => setAsking(false)}
        >
          <p>It stops at once. Nothing of it is saved. The incident stays as it is.</p>
        </Confirmation>
      )}
    </section>
  )
}
