// The story that the demo and the smoke test of incidents send to the running stack.
import { isDeepStrictEqual } from 'node:util'
import { check, send, sql } from './stack.mjs'

const MINUTE_MS = 60_000
const PERIOD_MINUTES = 30
const POOL_SIZE = 100
export const POOL_ERROR = 'unable to acquire connection'

/** The time in which the story's incident happens: up to now, by the containers' own clock. */
export async function findWindow() {
  // The clock on this computer can differ. A whole minute reads better.
  const now = Number(await sql('select extract(epoch from now()) * 1000'))
  const end = Math.floor(now / MINUTE_MS) * MINUTE_MS
  return { start: end - PERIOD_MINUTES * MINUTE_MS, end }
}

/** What the payment service sent: a quiet period, then one in which its connection pool fills up. */
export function tellStory(incidentStart) {
  const logs = []
  const metrics = []
  for (let minute = -PERIOD_MINUTES; minute < PERIOD_MINUTES; minute++) {
    const at = (second) => new Date(incidentStart + minute * MINUTE_MS + second * 1000).toISOString()
    const log = (second, severity, message, attributes = {}) =>
      logs.push({ timestamp: at(second), severity, message, attributes: { 'http.route': '/pay', ...attributes } })
    const gauge = (name, unit, value) => metrics.push({ timestamp: at(0), name, type: 'gauge', unit, value })

    // 0 while it is quiet, then up to 1 in 20 minutes.
    const trouble = Math.min(Math.max(minute / 20, 0), 1)
    gauge('db.client.connection.used', '{connection}', Math.round(20 + 78 * trouble))
    gauge('db.client.connection.max', '{connection}', POOL_SIZE)
    gauge('http.server.request.duration.p95', 'ms', Math.round(200 + 3800 * trouble ** 2))

    log(5, 'info', 'Payment accepted', { 'http.response.status_code': 200 })
    // Harmless: as frequent before the incident as during it.
    if (minute % 10 === 0) log(15, 'warn', 'Exchange rates are 2 minutes old, using the cached ones')
    if (minute === 16) log(20, 'warn', `Connection pool is almost full: 82 of ${POOL_SIZE} in use`)
    // One more error in each of the last minutes, up to 13.
    for (let error = 0; error <= minute - 17; error++) {
      log(25 + 2 * error, 'error', `${POOL_ERROR} from pool within 3000 ms`, {
        'http.response.status_code': 503,
        'db.client.connection.pool.name': 'payments',
      })
    }
  }
  return { logs, metrics }
}

export async function sendStory(key, story) {
  for (const [path, records] of Object.entries(story)) {
    const { status, json } = await send(path, key, JSON.stringify({ records }))
    const stored = { accepted: records.length, duplicates: 0, rejected: [] }
    check(`all ${records.length} ${path} are accepted`, status === 202 && isDeepStrictEqual(json, stored))
  }
}
