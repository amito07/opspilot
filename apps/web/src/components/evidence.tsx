'use client'

import { type ReactNode, useId } from 'react'
import { useOnce } from '@/lib/api'
import type { Evidence, Report } from '@/lib/types'
import { Loading } from './loading'
import { Time } from './time'

const SOURCES: Record<string, string> = { logs: 'Logs', metrics: 'Metrics', deployments: 'Deployments' }

/** The ID of the element that a label leads to. */
export function evidenceAnchor(label: string): string {
  return `evidence-${label}`
}

/** One piece of evidence. Its details are loaded when it is opened for the first time. */
export function EvidenceItem({
  investigationId,
  evidence: { id, label, source, summary, recordCount },
  isOpen,
  wasOpened,
  onToggle,
}: {
  investigationId: string
  evidence: Report['evidence'][number]
  isOpen: boolean
  wasOpened: boolean
  onToggle: () => void
}) {
  const { data, failure } = useOnce<Evidence>(wasOpened ? `investigations/${investigationId}/evidence/${id}` : null)
  return (
    <details open={isOpen}>
      <summary
        id={evidenceAnchor(label)}
        onClick={(event) => {
          event.preventDefault()
          onToggle()
        }}
      >
        <strong>{label}</strong> <bdi>{summary}</bdi>
      </summary>
      <p className="soft">
        <span>{SOURCES[source] ?? source}</span>, <span>{recordCount === 1 ? '1 record' : `${recordCount} records`}</span>
      </p>
      {wasOpened && (data ? <Details evidence={data} /> : <Loading failure={failure} />)}
    </details>
  )
}

function Details({ evidence: { excerpt, query } }: { evidence: Evidence }) {
  const id = useId()
  const facts = describeQuery(query)
  return (
    <>
      {excerpt && (
        <>
          <p id={id}>An example:</p>
          <blockquote aria-labelledby={id} className="written">
            {excerpt}
          </blockquote>
        </>
      )}
      {facts.length > 0 && (
        <>
          <p>What was searched:</p>
          <dl className="facts">
            {facts.map(({ name, value }) => (
              <div key={name} className="pair">
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </>
  )
}

// As the worker writes them in app/evidence.py. What this page does not know is left out.
const QUERY_NAMES: Record<string, string> = {
  service: 'Service',
  contains: 'Search text',
  pattern: 'Message (# is any number)',
  severities: 'Severity',
  name: 'Metric',
  type: 'Type',
  unit: 'Unit',
  server: 'Server',
  window: 'Time',
  period: 'Time',
  baseline: 'Compared with',
}

function describeQuery(query: unknown): { name: string; value: ReactNode }[] {
  if (typeof query !== 'object' || query === null) return []
  const values = query as Record<string, unknown>
  return Object.entries(QUERY_NAMES).flatMap(([key, name]) => {
    const value = describeValue(values[key])
    return value === null ? [] : [{ name, value }]
  })
}

function describeValue(value: unknown): ReactNode {
  if (typeof value === 'string' && value !== '') return <bdi>{value}</bdi>
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string').join(', ') || null
  const { from, to } = (value ?? {}) as { from?: unknown; to?: unknown }
  if (typeof from !== 'string' || typeof to !== 'string') return null
  return (
    <>
      <Time at={from} /> to <Time at={to} />
    </>
  )
}
