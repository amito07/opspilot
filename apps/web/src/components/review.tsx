'use client'

import { useState } from 'react'
import { request } from '@/lib/api'
import { SECRET_REMOVED, wasScrubbed } from '@/lib/incidents'
import { useSession } from '@/lib/session'
import type { Decision, Hypothesis, Review } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'
import { CancelButton, Dialog } from './dialog'
import { Form, TextField } from './form'
import { Time } from './time'

const DECISIONS: Record<Decision, { button: string; text: string; look: string; meaning: string }> = {
  accepted: {
    button: 'Accept',
    text: 'Accepted',
    look: 'good',
    meaning: 'You find this explanation plausible and worth acting on.',
  },
  rejected: { button: 'Reject', text: 'Rejected', look: 'bad', meaning: 'You think that this was not the cause.' },
  confirmed: {
    button: 'Mark as confirmed cause',
    text: 'Confirmed cause',
    look: 'good',
    meaning: 'You know that this was the cause, for example because fixing it ended the incident.',
  },
}

/** What people think of an explanation. The newest review counts. */
export function Reviews({ hypothesis, reload }: { hypothesis: Hypothesis; reload: () => void }) {
  const { can } = useSession()
  const [deciding, setDeciding] = useState<Decision | null>(null)
  const [newest, ...earlier] = hypothesis.reviews
  return (
    <>
      {newest && <ReviewEntry review={newest} />}
      {earlier.length > 0 && (
        <details>
          <summary>Earlier reviews ({earlier.length})</summary>
          {earlier.map((review) => (
            <ReviewEntry key={review.id} review={review} />
          ))}
        </details>
      )}
      {can('engineer') && (
        <div className="actions">
          {(Object.keys(DECISIONS) as Decision[]).map((decision) => (
            <button key={decision} type="button" onClick={() => setDeciding(decision)}>
              {DECISIONS[decision].button}
            </button>
          ))}
        </div>
      )}
      {deciding && (
        <ReviewDialog
          hypothesis={hypothesis}
          decision={deciding}
          onClose={() => setDeciding(null)}
          done={() => {
            setDeciding(null)
            reload()
          }}
        />
      )}
    </>
  )
}

function ReviewEntry({ review: { decision, note, reviewer, createdAt } }: { review: Review }) {
  const { text, look } = DECISIONS[decision as Decision] ?? { text: decision, look: 'plain' }
  return (
    <div className="review">
      <p>
        <span className={`tag ${look}`}>{text}</span> by <bdi>{reviewer.name ?? 'A former member'}</bdi>,{' '}
        <Time at={createdAt} />
      </p>
      {note && <blockquote className="written">{note}</blockquote>}
    </div>
  )
}

function ReviewDialog({
  hypothesis: { id, statement },
  decision,
  done,
  onClose,
}: {
  hypothesis: Hypothesis
  decision: Decision
  done: () => void
  onClose: () => void
}) {
  const { announce } = useSession()
  const [note, setNote] = useState('')
  const hasNote = note.trim() !== ''
  const form = useSubmit(
    () => request<Review>('POST', `hypotheses/${id}/reviews`, { decision, ...(hasNote && { note }) }),
    (review) => {
      if (hasNote && wasScrubbed(note, review.note ?? '')) announce(SECRET_REMOVED)
      done()
    },
  )
  const { button, meaning } = DECISIONS[decision]
  return (
    <Dialog title={`${button}?`} onClose={onClose}>
      <Form form={form} fields={['note']} button={button} more={<CancelButton onClick={onClose} />}>
        <blockquote className="written">{statement}</blockquote>
        <p>{meaning} You cannot remove a review, but a newer one replaces it.</p>
        <TextField
          label="Note (optional)"
          name="note"
          hint="Everybody in the organization can read it. Secrets are removed."
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}
