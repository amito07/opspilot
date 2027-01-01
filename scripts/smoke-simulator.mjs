// Proves on the running stack that every scenario of the simulator loads completely, that two never mix, and that what
// is stored does not give an answer away. Start the stack first with `pnpm stack:up`. Removes what it stored.
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { SCENARIOS } from '../simulator/index.mjs'
import { loadScenario } from '../simulator/load.mjs'
import { check, countRows, createOrganization, onlyRows, run, sql } from './stack.mjs'

const KINDS = { logs: 'application_logs', metrics: 'metric_samples', deployments: 'deployment_events' }

/** How many records of each kind each service has in this environment. */
async function readCounts(organizationId, environment) {
  const counts = Object.entries(KINDS).map(
    ([kind, table]) => `'${kind}', (select count(*) from ${table} t where t.environment_id = e.id)`,
  )
  return JSON.parse(
    await sql(`select json_object_agg(s.name, json_build_object(${counts.join(', ')}))
      from service_environments e join services s on s.id = e.service_id
      where e.organization_id = '${organizationId}' and e.name = '${environment}'`),
  )
}

/** Everything that an investigation could read about these scenarios, as text. */
async function readStored(organizationId) {
  const tables = [...Object.values(KINDS), 'incidents', 'services', 'service_environments']
  const texts = []
  for (const table of tables) {
    texts.push(await sql(`select row_to_json(t) from ${table} t where organization_id = '${organizationId}'`))
  }
  return texts.join('\n').toLowerCase()
}

async function main(toRemove) {
  const answers = JSON.parse(await readFile(new URL('../apps/ai-engine/evaluation/expected.json', import.meta.url), 'utf8'))
  const organizationId = await createOrganization('Smoke test of incidents', toRemove)
  const bystanderId = await createOrganization('Smoke test of incidents, unused', toRemove)

  const loaded = []
  for (const scenario of SCENARIOS) loaded.push({ scenario, ...(await loadScenario(scenario, organizationId)) })
  for (const { scenario, environment, sent } of loaded) {
    const isComplete = isDeepStrictEqual(await readCounts(organizationId, environment), sent)
    check(`${scenario.id} is stored completely, and alone in its environment`, isComplete)
  }
  const calls = await sql(`select string_agg(s.name || ' ' || o.name, ',' order by s.name) from service_dependencies d
    join services s on s.id = d.service_id join services o on o.id = d.depends_on_id
    where d.organization_id = '${organizationId}'`)
  check('the services that call another one are declared', calls === 'order-service inventory-service,payment-service fraud-service')
  const incidents = await sql(`select id from incidents where organization_id = '${organizationId}' order by id`)
  const expectedIncidents = loaded.map(({ incidentId }) => incidentId).sort()
  check('every scenario has its incident', isDeepStrictEqual(incidents.split(/\r?\n/), expectedIncidents))

  const stored = await readStored(organizationId)
  // Without this, a search that finds nothing could mean that nothing was read.
  const samples = SCENARIOS.flatMap(({ title, service, tell }) => [title, tell(0)[service].logs[0].message])
  check('the search finds the title and a log message of every scenario', samples.every((text) => stored.includes(text.toLowerCase())))
  const hidden = Object.entries(answers).flatMap(([id, { cause, giveaways }]) => [id, ...(cause ? [cause] : []), ...giveaways])
  const found = [...hidden, 'simulat', 'scenario', 'evaluation'].filter((text) => stored.includes(text.toLowerCase()))
  check(`no answer is in what is stored${found.length ? `, but found: ${found.join(', ')}` : ''}`, found.length === 0)
  check('the other new organization has no rows', isDeepStrictEqual(await countRows(bystanderId), onlyRows()))
}

await run(main, { limitMs: 120_000 })
