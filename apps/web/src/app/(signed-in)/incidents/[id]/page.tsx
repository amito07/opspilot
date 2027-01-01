'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { CancelButton, Dialog } from '@/components/dialog'
import { Failure, Field, Form, SelectField, TextField } from '@/components/form'
import { Heading } from '@/components/heading'
import { LoadMore } from '@/components/load-more'
import { Loading } from '@/components/loading'
import { StartInvestigation } from '@/components/start-investigation'
import { Time } from '@/components/time'
import { ApiFailure, request, useApiPages, usePolling } from '@/lib/api'
import {
  actorOf,
  describeEntry,
  formatNumber,
  investigationOf,
  NEXT_STATUSES,
  SECRET_REMOVED,
  SEVERITIES,
  severityOptions,
  STATUSES,
  wasScrubbed,
} from '@/lib/incidents'
import { investigationPath, investigationStatus, isQuiet } from '@/lib/investigations'
import { useSession } from '@/lib/session'
import type { Comment, Incident, IncidentDetail, Severity, Status, Timeline } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

// The refusals that mean that this page shows an older state.
const OUTDATED = ['invalid_transition', 'incident_closed']
// As in the API.
const MAX_INVESTIGATIONS = 20

export default function IncidentPage() {
  const path = `incidents/${encodeURIComponent(useParams<{ id: string }>().id)}`
  const { can, announce } = useSession()
  const { data: incident, failure, reload: reloadIncident } = usePolling<IncidentDetail>(path, isQuiet)
  const timeline = useApiPages<Timeline>(`${path}/timeline`)
  const [isEditing, setEditing] = useState(false)
  const canChange = can('engineer')
  const shownStatus = useRef<HTMLSpanElement>(null)

  // When an investigation has made a step, the timeline has a new entry.
  const { reload: reloadTimeline } = timeline
  const progress = incident?.investigations.map(({ id, status }) => id + status).join()
  const shownProgress = useRef(progress)
  useEffect(() => {
    if (shownProgress.current !== undefined && shownProgress.current !== progress) reloadTimeline()
    shownProgress.current = progress
  })

  if (!incident) {
    return (
      <>
        <Heading title="Incident" />
        <Loading failure={failure} />
      </>
    )
  }

  const reload = () => {
    void reloadIncident()
    timeline.reload()
  }
  const statusChanged = async () => {
    timeline.reload()
    await reloadIncident()
    // The button that had the focus is gone.
    shownStatus.current?.focus()
  }
  const showAsItIs = () => {
    announce('Somebody else has changed this incident. This is how it is now.')
    reload()
  }
  /** Sends a change. If somebody else was faster, shows how the incident is now. */
  const change = async (body: object): Promise<Incident | null> => {
    try {
      return await request<Incident>('PATCH', path, body)
    } catch (failure) {
      if (!(failure instanceof ApiFailure) || !OUTDATED.includes(failure.code)) throw failure
      showAsItIs()
      return null
    }
  }
  const status = incident.status as Status
  const number = formatNumber(incident.number)
  return (
    <>
      <Heading
        title={`${number} ${incident.title}`}
        actions={
          canChange &&
          status !== 'closed' && (
            <button type="button" onClick={() => setEditing(true)}>
              Edit
            </button>
          )
        }
      >
        <span className="soft">{number}</span> <bdi>{incident.title}</bdi>
      </Heading>

      <section className="card">
        <dl className="facts">
          <dt>Status</dt>
          <dd>
            <span ref={shownStatus} tabIndex={-1} className={`tag ${STATUSES[status].look}`}>{STATUSES[status].text}</span>
          </dd>
          <dt>Severity</dt>
          <dd>{SEVERITIES[incident.severity as Severity]}</dd>
          <dt>Service</dt>
          <dd>
            <Link href={`/services/${incident.service.id}`}>{incident.service.name}</Link> / {incident.environment.name}
          </dd>
          <dt>Window</dt>
          <dd>
            <Time at={incident.from} /> to <Time at={incident.to} />
          </dd>
        </dl>
        {status === 'closed' && <p>The incident is closed. Reopen it to change it.</p>}
        {canChange && <StatusButtons key={status} status={status} change={change} done={statusChanged} />}
      </section>

      <section className="card">
        <h2>Investigations</h2>
        {canChange && status !== 'closed' && isQuiet(incident) && (
          <StartInvestigation incidentId={incident.id} outdated={showAsItIs} />
        )}
        {incident.investigations.length === 0 ? (
          <p className="soft">None yet</p>
        ) : (
          <ul className="list">
            {incident.investigations.map(({ id, status: state, createdAt }) => (
              <li key={id} className="row">
                <Link href={investigationPath(incident.id, id)}>
                  Investigation of <Time at={createdAt} />
                </Link>
                <span className="tag plain">{investigationStatus(state)}</span>
              </li>
            ))}
          </ul>
        )}
        {incident.investigations.length >= MAX_INVESTIGATIONS && (
          <p className="soft">These are the newest {MAX_INVESTIGATIONS}.</p>
        )}
      </section>

      <section className="card">
        <h2>Timeline</h2>
        {canChange && <CommentForm path={path} done={timeline.reload} />}
        {!timeline.pages ? (
          <Loading failure={timeline.failure} />
        ) : (
          <>
            <ol className="list">
              {timeline.pages
                .flatMap(({ entries }) => entries)
                .map((entry) => (
                  <li key={entry.id}>
                    <p className="soft">
                      <Time at={entry.createdAt} />
                    </p>
                    <p>
                      <bdi>{actorOf(entry)}</bdi> {describeEntry(entry)}
                    </p>
                    {investigationOf(entry) && (
                      <p>
                        <Link href={investigationPath(incident.id, investigationOf(entry)!)}>Open the investigation</Link>
                      </p>
                    )}
                    {entry.comment !== undefined && <blockquote className="written">{entry.comment}</blockquote>}
                  </li>
                ))}
            </ol>
            <LoadMore {...timeline} />
          </>
        )}
      </section>

      {isEditing && (
        <EditDialog
          incident={incident}
          change={change}
          onClose={() => setEditing(false)}
          done={() => {
            setEditing(false)
            reload()
          }}
        />
      )}
    </>
  )
}

type Change = (body: object) => Promise<Incident | null>

/** They share one submission, so that a second click on another button is not sent either. */
function StatusButtons({ status, change, done }: { status: Status; change: Change; done: () => Promise<void> }) {
  const [wanted, setWanted] = useState<Status | null>(null)
  const { submit, busy, failure } = useSubmit((next) => change({ status: next }), () => void done())
  return (
    <>
      <Failure failure={failure} />
      <div className="actions">
        {NEXT_STATUSES[status].map(({ status: next, text }) => (
          <button
            key={next}
            type="button"
            aria-disabled={busy}
            onClick={(event) => {
              // The second click of a double click, which may hit the button that took this one's place.
              if (event.detail > 1) return
              if (!busy) setWanted(next)
              void submit(event, next)
            }}
          >
            {text}
            {busy && wanted === next && '…'}
          </button>
        ))}
      </div>
    </>
  )
}

function CommentForm({ path, done }: { path: string; done: () => void }) {
  const { announce } = useSession()
  const [body, setBody] = useState('')
  const form = useSubmit(
    () => request<Comment>('POST', `${path}/comments`, { body }),
    (comment) => {
      if (wasScrubbed(body, comment.body)) announce(SECRET_REMOVED)
      setBody('')
      done()
    },
    () => (body.trim() === '' ? { field: 'body', message: 'Enter a comment' } : null),
  )
  return (
    <Form form={form} fields={['body']} button="Add comment">
      <TextField
        label="Comment"
        name="body"
        hint="Everybody in the organization can read it. It cannot be changed later. Secrets are removed."
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
    </Form>
  )
}

function EditDialog({
  incident,
  change,
  done,
  onClose,
}: {
  incident: IncidentDetail
  change: Change
  done: () => void
  onClose: () => void
}) {
  const { announce } = useSession()
  // As it was when this opened. Only what the person changes is sent, to keep what others have changed since.
  const [before] = useState(incident)
  const [title, setTitle] = useState(before.title)
  const [severity, setSeverity] = useState(before.severity)
  const changes = {
    ...(title !== before.title && { title }),
    ...(severity !== before.severity && { severity }),
  }
  const form = useSubmit(
    async () => (Object.keys(changes).length > 0 ? change(changes) : null),
    (changed) => {
      if (changed && wasScrubbed(title, changed.title)) announce(SECRET_REMOVED)
      done()
    },
    () => (title.trim() === '' ? { field: 'title', message: 'Enter a title' } : null),
  )
  return (
    <Dialog title="Edit the incident" onClose={onClose}>
      <Form form={form} fields={['title', 'severity']} button="Save" more={<CancelButton onClick={onClose} />}>
        <Field
          label="Title"
          name="title"
          autoComplete="off"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <SelectField
          label="Severity"
          name="severity"
          options={severityOptions}
          value={severity}
          onChange={(event) => setSeverity(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}
