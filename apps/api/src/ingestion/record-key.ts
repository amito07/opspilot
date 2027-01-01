import { createHash } from 'node:crypto'

/**
 * What a record that is sent again has in common with the first one: its event ID, or else its contents as they are
 * stored. Only a hash is kept, because an event ID can hold anything, even a secret.
 */
export function recordKey(eventId: string | null, record: object): Buffer {
  const text = eventId === null ? `record:${JSON.stringify(record, withSortedFields)}` : `event:${eventId}`
  return createHash('sha256').update(text).digest()
}

function withSortedFields(_name: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
}
