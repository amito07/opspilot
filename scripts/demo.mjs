// Shows a first investigation on the running stack: sends a story through the public API, creates an incident,
// has it investigated and prints the report. Then checks what was stored, and removes it.
// Start the stack first with `pnpm stack:up`. With `--keep`, what was stored stays.
import { isDeepStrictEqual, parseArgs } from 'node:util'
import {
  check,
  compose,
  countRows,
  createOrganization,
  KEY,
  onlyRows,
  operator,
  removalSql,
  run,
  send,
  sql,
  UUID,
} from './stack.mjs'

const { keep } = parseArgs({ options: { keep: { type: 'boolean' } } }).values

const MINUTE_MS = 60_000
const PERIOD_MINUTES = 30
const POOL_SIZE = 100
const POOL_ERROR = 'unable to acquire connection'
const PLACE = ['--service', 'payment-service', '--environment', 'production']
// The sentences that show-report ends a failed or unfinished investigation with. They hold no data.
const REPORT_FAILURE =
  /^The investigation (failed (because|for) [a-z ]+\.( Is Ollama running\?)?|is still (queued|running))$/i

/** The model that the running AI engine uses, which can differ from the settings since it was started. */
async function readModel() {
  const { stdout } = await compose(['exec', '-T', 'ai-engine', 'printenv', 'LLM_PROVIDER', 'OLLAMA_MODEL'])
  const [provider, name] = stdout.trim().split(/\r?\n/)
  return { isFake: provider === 'fake', name }
}

/** What the payment service sent: a quiet period, then one in which its connection pool fills up. */
function tellStory(incidentStart) {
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

async function sendStory(key, story) {
  for (const [path, records] of Object.entries(story)) {
    const { status, json } = await send(path, key, JSON.stringify({ records }))
    const stored = { accepted: records.length, rejected: [] }
    check(`all ${records.length} ${path} are accepted`, status === 202 && isDeepStrictEqual(json, stored))
  }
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
            else ${storedRecords('metric_samples')} end,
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
  check('the pool error is cited', evidence.some(({ id, poolErrors }) => poolErrors > 0 && cited.includes(id)))
}

async function main(toRemove) {
  const model = await readModel()
  console.log(model.isFake ? 'Using the fake model, which writes test output' : `Using the AI model ${model.name}`)

  const organizationId = await createOrganization('Demo', toRemove)
  const bystanderId = await createOrganization('Demo, unused', toRemove)
  const organization = ['--organization', organizationId]
  const key = await operator(['create-credential', ...organization, ...PLACE, '--capabilities', 'logs,metrics'], KEY)

  // The containers' own clock, because the one on this computer can differ. A whole minute reads better.
  const now = Number(await sql('select extract(epoch from now()) * 1000'))
  const end = Math.floor(now / MINUTE_MS) * MINUTE_MS
  const start = end - PERIOD_MINUTES * MINUTE_MS
  await sendStory(key, tellStory(start))

  const window = ['--from', new Date(start).toISOString(), '--to', new Date(end).toISOString()]
  const about = ['--title', 'Payments are slow and failing', '--severity', 'sev2']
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

  docker compose exec -T postgres psql -U opspilot -d opspilot -q -c "${removalSql(organizationId)}"
`)
}

// Set once there is something to keep.
let kept
// Longer than show-report waits, so that its own sentence is shown.
await run(main, { limitMs: 120_000 })
if (kept) printHowToContinue(kept)
