// Proves on the running stack what the investigation agent promises, whatever the model answers: every cause rests on
// saved evidence that changed, services that are connected are looked at, and the limits hold. Start the stack first
// with `pnpm stack:up`. Works with the real and the fake model. Removes what it stored.
import { setTimeout as sleep } from 'node:timers/promises'
import { loadScenario } from '../simulator/load.mjs'
import { SCENARIOS } from '../simulator/index.mjs'
import { check, compose, createOrganization, operator, readClock, run, SafeError, sql, UUID } from './stack.mjs'

// The same limits as in apps/ai-engine/app/agent.py.
const MAX_TOOL_CALLS = 20
const MAX_MODEL_CALLS = 12
const UNCHANGED = ', about the same as before'
const FINISHED = ['completed', 'inconclusive', 'failed', 'cancelled']

/** What is stored of an investigation, read from the database, because a report could hide a mistake. */
async function readResult(id) {
  return JSON.parse(
    await sql(`select json_build_object(
      'status', v.status,
      'errorCode', v.error_code,
      'testOutput', (select content->'testOutput' from investigation_reports where investigation_id = v.id),
      'evidence', (select coalesce(json_agg(json_build_object('id', id, 'source', source, 'summary', summary,
          'service', query->>'service')), '[]') from investigation_evidence where investigation_id = v.id),
      'hypotheses', (select coalesce(json_agg(json_build_object('strength', h.strength, 'supports', array(
          select evidence_id from hypothesis_evidence l where l.hypothesis_id = h.id and l.relation = 'supports'
        ))), '[]') from investigation_hypotheses h where h.investigation_id = v.id),
      'toolCalls', (select count(*) from investigation_steps
          where investigation_id = v.id and kind in ('first_look', 'tool')),
      'reports', (select count(*) from investigation_steps where investigation_id = v.id and kind = 'report'),
      'modelCalls', (select count(*) from llm_calls where investigation_id = v.id)
    ) from investigations v where v.id = '${id}'`),
  )
}

async function investigate(organizationId, incidentId) {
  const organization = ['--organization', organizationId]
  const id = await operator(['start-investigation', ...organization, '--incident', incidentId], UUID)
  while (!FINISHED.includes(await sql(`select status from investigations where id = '${id}'`))) await sleep(500)
  return readResult(id)
}

function checkResult(id, { status, errorCode, evidence, hypotheses, toolCalls, reports, modelCalls }) {
  const hasEnded = status === 'completed' || status === 'inconclusive'
  check(`${id} ends with a report (${errorCode ?? status})`, hasEnded && reports === 1)
  const summaries = new Map(evidence.map((item) => [item.id, item.summary]))
  check(
    `${id}: every cause has saved evidence of this investigation, and something of it changed`,
    evidence.length > 0 &&
      hypotheses.every(
        ({ supports }) =>
          supports.length > 0 &&
          supports.every((evidenceId) => summaries.has(evidenceId)) &&
          supports.some((evidenceId) => !summaries.get(evidenceId).endsWith(UNCHANGED)),
      ),
  )
  const hasClearCause = hypotheses.some(({ strength }) => strength !== 'weak')
  check(`${id}: only a cause that is more than weak completes it`, hasClearCause === (status === 'completed'))
  const used = `${toolCalls} checks, ${modelCalls} model calls`
  check(
    `${id} stays within its limits (${used})`,
    toolCalls >= 4 && toolCalls <= MAX_TOOL_CALLS && modelCalls >= 1 && modelCalls <= MAX_MODEL_CALLS,
  )
}

async function main(toRemove) {
  const since = await readClock()
  const organizationId = await createOrganization('Smoke test of the agent', toRemove)
  const scenarios = ['INC-002', 'INC-003', 'INC-006'].map((id) => SCENARIOS.find((scenario) => scenario.id === id))
  const results = {}
  for (const scenario of scenarios) {
    const { incidentId } = await loadScenario(scenario, organizationId)
    results[scenario.id] = await investigate(organizationId, incidentId)
    checkResult(scenario.id, results[scenario.id])
  }
  const has = (id, condition) => results[id].evidence.some(condition)
  check('INC-002 has the deployment as evidence', has('INC-002', ({ source }) => source === 'deployments'))
  check('INC-003 has evidence of the service that it calls', has('INC-003', ({ service }) => service === 'inventory-service'))
  if (results['INC-006'].testOutput === false) {
    check('INC-006, where nothing tells the cause, is inconclusive', results['INC-006'].status === 'inconclusive')
  }

  const { stdout, stderr } = await compose(['logs', '--no-color', '--since', since, 'ai-engine'])
  const logs = stdout + stderr
  // Without this, a search that finds nothing could mean that nothing was read.
  if (!logs.includes('attempt_finished')) throw new SafeError('The logs of the AI engine could not be read')
  const texts = scenarios.flatMap(({ title, service, tell }) => [title, ...tell(0)[service].logs.map(({ message }) => message)])
  check('the logs of the AI engine hold no title and no log message', !texts.some((text) => logs.includes(text)))
}

await run(main, { limitMs: 300_000 })
