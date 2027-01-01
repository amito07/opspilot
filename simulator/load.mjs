import { isDeepStrictEqual } from 'node:util'
import { request, SafeError, send } from '../scripts/stack.mjs'
import { PERIOD_MINUTES } from './timeline.mjs'

const MINUTE_MS = 60_000
const MAX_BATCH = 500

/** The time in which an incident happens: up to the last whole minute, by the server's clock. */
export async function findWindow(key) {
  // The clock on this computer can differ. The API's answer has the time in its header.
  const { status, headers } = await request('integrations/test', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
  })
  const now = Date.parse(headers.get('Date'))
  if (status !== 200 || Number.isNaN(now)) throw new SafeError('The API did not accept the new credential')
  const end = Math.floor(now / MINUTE_MS) * MINUTE_MS
  return { start: end - PERIOD_MINUTES * MINUTE_MS, end }
}

/** Sends what one service sent. Fails unless every record is stored, and returns how many there are of each kind. */
export async function sendTelemetry(key, telemetry) {
  const counts = {}
  for (const [kind, records] of Object.entries(telemetry)) {
    counts[kind] = records.length
    for (let from = 0; from < records.length; from += MAX_BATCH) {
      const batch = records.slice(from, from + MAX_BATCH)
      const { status, json } = await send(kind, key, JSON.stringify({ records: batch }))
      if (status !== 202 || !isDeepStrictEqual(json, { accepted: batch.length, duplicates: 0, rejected: [] })) {
        throw new SafeError(`The API did not store all ${kind} (status ${status})`)
      }
    }
  }
  return counts
}
