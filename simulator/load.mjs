import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { KEY, operator, request, SafeError, send, UUID } from '../scripts/stack.mjs'
import { PERIOD_MINUTES } from './timeline.mjs'

const MINUTE_MS = 60_000
const MAX_BATCH = 500
const CAPABILITIES = ['--capabilities', 'logs,metrics,deployments', '--expires-in-days', '1']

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

/**
 * Sends everything of a scenario to this organization and creates its incident. Calls `onPlace` with the name of the new
 * environment once it exists, because it stays if something fails after that.
 */
export async function loadScenario(scenario, organizationId, onPlace = () => {}) {
  const organization = ['--organization', organizationId]
  // One of its own, so that it mixes neither with another scenario nor with a real service's records.
  const environment = `production-${randomBytes(3).toString('hex')}`
  const placeOf = (service) => [...organization, '--service', service, '--environment', environment]
  const createKey = (service) => operator(['create-credential', ...placeOf(service), ...CAPABILITIES], KEY)

  const key = await createKey(scenario.service)
  onPlace(environment)
  const { start, end } = await findWindow(key)
  const sent = {}
  for (const [service, telemetry] of Object.entries(scenario.tell(start))) {
    sent[service] = await sendTelemetry(service === scenario.service ? key : await createKey(service), telemetry)
    // The incident's service calls every other one in a scenario.
    if (service !== scenario.service) {
      const calls = ['--service', scenario.service, '--depends-on', service]
      await operator(['add-dependency', ...organization, ...calls], /^[a-z0-9-]+ depends on [a-z0-9-]+$/)
    }
  }
  const window = ['--from', new Date(start).toISOString(), '--to', new Date(end).toISOString()]
  const about = ['--title', scenario.title, '--severity', scenario.severity]
  const incidentId = await operator(['create-incident', ...placeOf(scenario.service), ...about, ...window], UUID)
  return { incidentId, environment, sent }
}
