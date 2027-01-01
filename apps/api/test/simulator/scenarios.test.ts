import { readFileSync } from 'node:fs'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { PERIOD_MINUTES, SCENARIOS, type Scenario, type Telemetry } from '../../../../simulator/index.mjs'
import { configureApp } from '../../src/http/configure-app.js'
import { type Kind, newSender, send } from '../ingestion/sender.js'
import { type Http, queryAsAdmin, startApp } from '../test-app.js'

interface Expected {
  status: 'completed' | 'inconclusive'
  cause: string | null
  mustNotBlame: string[]
  giveaways: string[]
}

const MINUTE_MS = 60_000
const BATCH = 500
// Half the quota of one minute, so that a scenario always loads.
const MAX_RECORDS = 3000
// Today's evidence holds no more of each.
const MAX_ITEMS = 5
const KINDS: Kind[] = ['logs', 'metrics', 'deployments']
const expectedFile = new URL('../../../ai-engine/evaluation/expected.json', import.meta.url)
const EXPECTED = JSON.parse(readFileSync(expectedFile, 'utf8')) as Record<string, Expected>

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

/** An incident that has just ended. */
const recentStart = () => (Math.floor(Date.now() / MINUTE_MS) - PERIOD_MINUTES) * MINUTE_MS
const countAll = (told: Telemetry) => KINDS.reduce((sum, kind) => sum + told[kind].length, 0)

/** What the database holds, in the form in which the records were sent. */
async function readStored(environmentId: string) {
  const [logs, metrics, deployments] = await Promise.all([
    queryAsAdmin('select timestamp, lower(severity) as severity, message, attributes from application_logs where environment_id = $1 order by id', [environmentId]),
    queryAsAdmin('select timestamp, name, type, unit, value, attributes from metric_samples where environment_id = $1 order by id', [environmentId]),
    queryAsAdmin('select timestamp, version, status, description from deployment_events where environment_id = $1 order by id', [environmentId]),
  ])
  const sent = (rows: Record<string, unknown>[]) => rows.map((row) => ({ ...row, timestamp: (row.timestamp as Date).toISOString() }))
  return { logs: sent(logs), metrics: sent(metrics), deployments: sent(deployments) }
}

describe.each(SCENARIOS.map((scenario): [string, Scenario] => [scenario.id, scenario]))('%s', (_id, scenario) => {
  test('is stored exactly as written', async () => {
    for (const [service, told] of Object.entries(scenario.tell(recentStart()))) {
      const { key, environmentId } = await newSender({ service })
      for (const kind of KINDS) {
        for (let from = 0; from < told[kind].length; from += BATCH) {
          const records = told[kind].slice(from, from + BATCH)
          await send(http, key, kind, records).expect(202, { accepted: records.length, duplicates: 0, rejected: [] })
        }
      }
      expect(await readStored(environmentId)).toEqual({
        logs: told.logs.map((record) => ({ attributes: {}, ...record })),
        metrics: told.metrics.map((record) => ({ attributes: {}, ...record })),
        deployments: told.deployments,
      })
    }
  })

  test('gives no answer away', () => {
    const { cause, giveaways } = EXPECTED[scenario.id]!
    const shown = JSON.stringify([scenario.title, scenario.service, scenario.tell(recentStart())]).toLowerCase()
    const hidden = [scenario.id, 'simulat', 'scenario', 'evaluation', cause ?? [], giveaways].flat()
    expect(hidden.filter((text) => shown.includes(text.toLowerCase()))).toEqual([])
  })

  test('is the same each time', () => {
    const start = Date.UTC(2027, 0, 1, 10)
    const withoutTimes = (told: object) => JSON.stringify(told, (name, value: unknown) => (name === 'timestamp' ? '' : value))
    expect(scenario.tell(start)).toEqual(scenario.tell(start))
    expect(withoutTimes(scenario.tell(start + 60 * MINUTE_MS))).toBe(withoutTimes(scenario.tell(start)))
  })

  test('fits the limits', () => {
    const start = recentStart()
    const all = scenario.tell(start)
    const half = PERIOD_MINUTES * MINUTE_MS
    for (const told of Object.values(all)) {
      expect(countAll(told)).toBeLessThanOrEqual(MAX_RECORDS)
      const times = KINDS.flatMap((kind) => told[kind].map(({ timestamp }) => Date.parse(timestamp)))
      expect(times.filter((time) => !(time >= start - half && time < start + half))).toEqual([])
    }
    const { logs, metrics } = all[scenario.service]!
    const notable = logs.filter(({ severity }) => ['warn', 'error', 'fatal'].includes(severity))
    expect(new Set(notable.map(({ message }) => message.replace(/\d+/g, '#'))).size).toBeLessThanOrEqual(MAX_ITEMS)
    expect(new Set(metrics.map(({ name }) => name)).size).toBeLessThanOrEqual(MAX_ITEMS)
  })
})

test('every scenario has an expected answer', () => {
  expect(SCENARIOS.map(({ id }) => id)).toEqual(Object.keys(EXPECTED))
  for (const { status, cause } of Object.values(EXPECTED)) expect(cause === null).toBe(status === 'inconclusive')
})
