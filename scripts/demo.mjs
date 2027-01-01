// Shows a first investigation on the running stack: sends a story through the public API, creates an incident,
// has it investigated and prints the report. Then checks what was stored, and removes it.
// Start the stack first with `pnpm stack:up`. With `--keep`, what was stored stays.
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { findWindow, sendTelemetry } from '../simulator/load.mjs'
import story, { POOL_ERROR } from '../simulator/scenarios/inc-001.mjs'
import {
  check,
  compose,
  countRows,
  createOrganization,
  KEY,
  onlyRows,
  operator,
  removalCommand,
  run,
  sql,
  UUID,
} from './stack.mjs'

const { keep } = parseArgs({ options: { keep: { type: 'boolean' } } }).values

const PLACE = ['--service', story.service, '--environment', 'production']
// The sentences that show-report ends a failed or unfinished investigation with. They hold no data.
const REPORT_FAILURE =
  /^The investigation (failed (because|for) [a-z ]+\.( Is Ollama running\?)?|is still (queued|running))$/i

/** The model that the running AI engine uses, which can differ from the settings since it was started. */
async function readModel() {
  const { stdout } = await compose(['exec', '-T', 'ai-engine', 'printenv', 'LLM_PROVIDER', 'OLLAMA_MODEL'])
  const [provider, name] = stdout.trim().split(/\r?\n/)
  return { isFake: provider === 'fake', name }
}

/** Reads the result from the database, because the printed report could hide a mistake. */
async function readResult(organizationId, investigationId) {
  const inOrganization = `organization_id = '${organizationId}'`
  const ofInvestigation = `${inOrganization} and investigation_id = '${investigationId}'`
  const storedRecords = (table, condition = 'true') =>
    `(select count(*) from ${table} where ${inOrganization} and id = any(e.source_ids) and ${condition})`
  return JSON.parse(
    await sql(`select json_build_object(
      'status', (select status from investigations where ${inOrganization} and id = '${investigationId}'),
      'report', (select content from investigation_reports where ${ofInvestigation}),
      'hypotheses', (select coalesce(json_agg(json_build_object(
          'evidenceIds', array(select evidence_id from hypothesis_evidence where ${ofInvestigation} and hypothesis_id = h.id)
        )), '[]') from investigation_hypotheses h where ${ofInvestigation}),
      'evidence', (select coalesce(json_agg(json_build_object(
          'id', id,
          'label', label,
          'sourceIds', source_ids,
          'storedSources', case source when 'logs' then ${storedRecords('application_logs')}
            when 'metrics' then ${storedRecords('metric_samples')}
            else ${storedRecords('deployment_events')} end,
          'poolErrors', ${storedRecords('application_logs', `message like '%${POOL_ERROR}%'`)}
        )), '[]') from investigation_evidence e where ${ofInvestigation})
    )`),
  )
}

function checkResult({ status, report, hypotheses, evidence }, model) {
  check('the investigation is completed', status === 'completed')
  if (model.isFake) {
    check('the report is marked as test output', report?.testOutput === true && report.model === null)
  } else {
    check('the report names the model that wrote it', report?.testOutput === false && report.model === model.name)
  }

  const cited = hypotheses.flatMap(({ evidenceIds }) => evidenceIds)
  const observed = report?.observations.map((observation) => observation.evidence) ?? []
  check(
    'every hypothesis cites evidence, and every citation exists',
    hypotheses.length > 0 &&
      hypotheses.every(({ evidenceIds }) => evidenceIds.length > 0) &&
      cited.every((id) => evidence.some((item) => item.id === id)) &&
      observed.length > 0 &&
      observed.every((label) => evidence.some((item) => item.label === label)),
  )
  check(
    'every source of the evidence is a stored record of this organization',
    evidence.length > 0 &&
      evidence.every(({ sourceIds, storedSources }) => sourceIds.length > 0 && storedSources === sourceIds.length),
  )
  const poolError = evidence.find(({ poolErrors }) => poolErrors > 0)
  check('the pool error is in the evidence', poolError !== undefined)
  // A real model may rest the same cause on the metrics alone. How often it does is for the evaluation to measure.
  if (model.isFake) check('the pool error is cited', cited.includes(poolError?.id))
}

async function main(toRemove) {
  const model = await readModel()
  console.log(model.isFake ? 'Using the fake model, which writes test output' : `Using the AI model ${model.name}`)

  const organizationId = await createOrganization('Demo', toRemove)
  const bystanderId = await createOrganization('Demo, unused', toRemove)
  const organization = ['--organization', organizationId]
  const key = await operator(['create-credential', ...organization, ...PLACE, '--capabilities', 'logs,metrics'], KEY)

  const { start, end } = await findWindow(key)
  const { logs, metrics } = await sendTelemetry(key, story.tell(start)[story.service])
  check(`all ${logs} logs and ${metrics} metrics are accepted`, true)

  const window = ['--from', new Date(start).toISOString(), '--to', new Date(end).toISOString()]
  const about = ['--title', story.title, '--severity', story.severity]
  const incidentId = await operator(['create-incident', ...organization, ...PLACE, ...about, ...window], UUID)
  const investigationId = await operator(['start-investigation', ...organization, '--incident', incidentId], UUID)

  const showReport = ['show-report', ...organization, '--investigation', investigationId]
  if (keep) {
    toRemove.delete(organizationId)
    kept = { organizationId, showReport }
  }
  const options = { safeLine: REPORT_FAILURE }
  const { stdout } = await compose(['run', '--rm', '-T', 'operator', ...showReport, '--wait'], options)
  process.stdout.write(`\n${stdout}\n`)

  checkResult(await readResult(organizationId, investigationId), model)
  check('the other new organization has no rows', isDeepStrictEqual(await countRows(bystanderId), onlyRows()))
}

function printHowToContinue({ organizationId, showReport }) {
  console.log(`
The organization with the story is kept. To see its report again:

  pnpm operator ${showReport.join(' ')}

To remove it with everything in it, and the accounts of people who are only in this organization:

  ${removalCommand(organizationId)}
`)
}

// Set once there is something to keep.
let kept
// Longer than show-report waits, so that its own sentence is shown.
await run(main, { limitMs: 240_000 })
if (kept) printHowToContinue(kept)
