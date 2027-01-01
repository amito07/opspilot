import type { Problem } from './use-submit'

// As in the API.
const MAX_WINDOW_MS = 6 * 60 * 60 * 1000
const CLOCK_TOLERANCE_MS = 60_000

/** Such as 2027-01-01 10:04 UTC. Reports and logs are in UTC too. */
export function formatUtc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

/** For a field of the type datetime-local, which shows UTC here. */
export function toUtcInput(date: Date): string {
  return date.toISOString().slice(0, 16)
}

/** Null for what is no time, such as 30 February. */
export function fromUtcInput(text: string): string | null {
  const date = new Date(`${text}Z`)
  if (Number.isNaN(date.getTime())) return null
  const iso = date.toISOString()
  return text.length >= 16 && iso.startsWith(text) ? iso : null
}

/** The same time where this person is, with the name of the zone. */
export function formatLocal(iso: string): string {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions()
  const text = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  return `${text} in your time zone (${timeZone})`
}

/** Why the API would refuse this window, given as in the fields `from` and `to`. */
export function windowProblem(from: string, to: string, now: Date): Problem | null {
  const [start, end] = [fromUtcInput(from), fromUtcInput(to)]
  if (!start) return { field: 'from', message: 'Enter a date and time' }
  if (!end) return { field: 'to', message: 'Enter a date and time' }
  const length = Date.parse(end) - Date.parse(start)
  if (length <= 0) return { field: 'to', message: 'The end must be after the start' }
  if (length > MAX_WINDOW_MS) return { field: 'to', message: 'The window can be at most 6 hours long' }
  if (Date.parse(end) > now.getTime() + CLOCK_TOLERANCE_MS) {
    return { field: 'to', message: 'The end must not be in the future. If it is still going on, use the current time' }
  }
  return null
}
