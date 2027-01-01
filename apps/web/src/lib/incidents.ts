import { investigationStatus } from './investigations'
import type { Severity, Status, TimelineEntry } from './types'

export const SEVERITIES: Record<Severity, string> = {
  sev1: 'sev1, critical',
  sev2: 'sev2, major',
  sev3: 'sev3, minor',
  sev4: 'sev4, low',
}
export const severityOptions = Object.entries(SEVERITIES).map(([value, label]) => ({ value, label }))

export const STATUSES: Record<Status, { text: string; look: string }> = {
  open: { text: 'Open', look: 'bad' },
  investigating: { text: 'Investigating', look: 'warn' },
  resolved: { text: 'Resolved', look: 'good' },
  closed: { text: 'Closed', look: 'plain' },
}

/** What a person can do next, as in the API, which decides. */
export const NEXT_STATUSES: Record<Status, { status: Status; text: string }[]> = {
  open: [
    { status: 'investigating', text: 'Mark as investigating' },
    { status: 'resolved', text: 'Resolve' },
  ],
  investigating: [{ status: 'resolved', text: 'Resolve' }],
  resolved: [
    { status: 'closed', text: 'Close' },
    { status: 'open', text: 'Reopen' },
  ],
  closed: [{ status: 'open', text: 'Reopen' }],
}

export const CHANGED_BY_OTHERS = 'Somebody else has changed this incident. This is how it is now.'
export const SECRET_REMOVED = 'Something that looked like a secret was removed.'

/** Whether the API has stored another text than the one that was typed. It removes secrets. */
export function wasScrubbed(typed: string, stored: string): boolean {
  return typed.replaceAll('\r\n', '\n').trim().normalize('NFC') !== stored
}

export function formatNumber(number: number): string {
  return `INC-${String(number).padStart(3, '0')}`
}

/** Who did it. An entry of somebody who has left has no name. */
export function actorOf({ actor }: TimelineEntry): string {
  if (actor.type === 'operator') return 'The operator'
  if (actor.type === 'system') return 'OpsPilot'
  return actor.name ?? 'A former member'
}

const REVIEWED: Record<string, string> = {
  accepted: 'accepted an explanation',
  rejected: 'rejected an explanation',
  confirmed: 'marked an explanation as the confirmed cause',
}

/** The investigation that an entry is about, if any. */
export function investigationOf({ action, targetId, details }: TimelineEntry): string | null {
  if (action.startsWith('investigation.')) return targetId
  return typeof details.investigationId === 'string' ? details.investigationId : null
}

/** The rest of the sentence after the actor. */
export function describeEntry({ action, details }: TimelineEntry): string {
  switch (action) {
    case 'incident.created':
      return 'created the incident'
    case 'incident.commented':
      return 'commented'
    case 'incident.status_changed':
      return `changed the status${fromTo(details)}`
    case 'incident.updated':
      return describeUpdate(details)
    case 'investigation.started':
      return 'started an investigation'
    case 'investigation.cancelled':
      return 'cancelled an investigation'
    case 'investigation.finished':
      return typeof details.status === 'string'
        ? `finished an investigation: ${investigationStatus(details.status).toLowerCase()}`
        : 'finished an investigation'
    case 'hypothesis.reviewed':
      return REVIEWED[String(details.decision)] ?? 'reviewed an explanation'
    default:
      // Newer than this page.
      return `did something that this page does not know (${action})`
  }
}

function describeUpdate({ fields, severity }: Record<string, unknown>): string {
  const names = Array.isArray(fields) ? fields : []
  const parts = [
    ...(names.includes('title') ? ['the title'] : []),
    ...(names.includes('severity') ? [`the severity${fromTo(severity)}`] : []),
  ]
  return `changed ${parts.join(', and ') || 'the incident'}`
}

function fromTo(value: unknown): string {
  const { from, to } = (value ?? {}) as { from?: unknown; to?: unknown }
  return typeof from === 'string' && typeof to === 'string' ? ` from ${from} to ${to}` : ''
}
