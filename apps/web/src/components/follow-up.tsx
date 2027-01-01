'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { request } from '@/lib/api'
import { SECRET_REMOVED, wasScrubbed } from '@/lib/incidents'
import { investigationPath, isRunning, newKey } from '@/lib/investigations'
import { useSession } from '@/lib/session'
import type { IncidentDetail, Investigation } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'
import { CancelButton, Dialog } from './dialog'
import { Form, TextField } from './form'

/** Offers another investigation that knows this finished one, or says why there can be none now. */
export function FollowUp({ incident, investigation }: { incident: IncidentDetail; investigation: Investigation }) {
  const { can } = useSession()
  const [isOpen, setOpen] = useState(false)
  if (!can('engineer')) return null
  const other = incident.investigations.find(({ id, status }) => id !== investigation.id && isRunning(status))
  return (
    <section className="card">
      <h2>Is a question still open?</h2>
      {incident.status === 'closed' ? (
        <p>The incident is closed. Reopen it to follow up.</p>
      ) : other ? (
        <p>
          <Link href={investigationPath(incident.id, other.id)}>Another investigation</Link> of this incident is running. You
          can follow up when it has finished.
        </p>
      ) : (
        <>
          <p>A follow-up is a new investigation that knows these explanations and what people decided about them.</p>
          <button type="button" onClick={() => setOpen(true)}>
            Follow up
          </button>
        </>
      )}
      {isOpen && <FollowUpDialog incidentId={incident.id} parentId={investigation.id} onClose={() => setOpen(false)} />}
    </section>
  )
}

function FollowUpDialog({ incidentId, parentId, onClose }: { incidentId: string; parentId: string; onClose: () => void }) {
  const router = useRouter()
  const { announce } = useSession()
  const [note, setNote] = useState('')
  // Another note is another request, for which the API refuses the old key.
  const [idempotencyKey, setKey] = useState(newKey)
  const hasNote = note.trim() !== ''
  const form = useSubmit(
    () =>
      request<Investigation>(
        'POST',
        `incidents/${incidentId}/investigations`,
        { parentInvestigationId: parentId, ...(hasNote && { note }) },
        { idempotencyKey },
      ),
    (investigation) => {
      if (hasNote && wasScrubbed(note, investigation.note ?? '')) announce(SECRET_REMOVED)
      router.push(investigationPath(incidentId, investigation.id))
      return 'leaving'
    },
  )
  return (
    <Dialog title="Follow up" onClose={onClose}>
      <Form form={form} fields={['note']} button="Start" more={<CancelButton onClick={onClose} />}>
        <TextField
          label="What should it look at? (optional)"
          name="note"
          hint="Up to 500 characters, such as “Look at the cache”. Secrets are removed."
          value={note}
          onChange={(event) => {
            setNote(event.target.value)
            setKey(newKey())
          }}
        />
      </Form>
    </Dialog>
  )
}
