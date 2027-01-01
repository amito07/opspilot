// Proves on the running stack that no investigation is lost: when the AI engine is killed or stopped in the middle of
// one, when a person cancels one, and when a start is sent twice. Start the stack first with `pnpm stack:up`.
// Stops the AI engine a few times, and always starts it again. Investigations of other organizations go on afterwards.
// Works with the real and the fake model. Prints no secret, and removes what it stored.
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { loadScenario } from '../simulator/load.mjs'
import story from '../simulator/scenarios/inc-001.mjs'
import {
  call,
  check,
  compose,
  createOrganization,
  join,
  newPerson,
  operator,
  readWebOrigin,
  refused,
  run,
  SafeError,
  secret,
  sql,
  TOKEN,
} from './stack.mjs'

const ENGINE = 'ai-engine'
const HOLDER = 'smoke-jobs'
const FINISHED = ['completed', 'inconclusive', 'failed', 'cancelled']

/** Starts an investigation as often as asked, at the same moment and with one key. */
async function start(engineer, incidentId, times = 1) {
  const headers = { 'Idempotency-Key': randomUUID() }
  const request = () => call(engineer, 'POST', `incidents/${incidentId}/investigations`, {}, { headers })
  const answers = await Promise.all(Array.from({ length: times }, request))
  const id = answers[0].json?.id
  if (!id) throw new SafeError('No investigation was started')
  return { id, answers }
}

async function readState(id) {
  return JSON.parse(
    await sql(`select json_build_object('status', v.status, 'errorCode', v.error_code, 'job', j.status,
        'attempts', j.attempts,
        'reports', (select count(*) from investigation_reports r where r.investigation_id = v.id),
        'ends', (select count(*) from audit_events a
          where a.target_id = v.id and a.action = 'investigation.finished'))
      from investigations v join jobs j on j.investigation_id = v.id where v.id = '${id}'`),
  )
}

async function waitUntil(what, limitMs, condition) {
  const deadline = Date.now() + limitMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new SafeError(`Gave up waiting until ${what}`)
    await sleep(250)
  }
}

const isBlocked = `'${HOLDER}' in (select h.application_name from pg_stat_activity h where h.pid = any(pg_blocking_pids(w.pid)))`

/** What the API runs to cancel. Here in the transaction that holds the lock, because the API would wait for that. */
const cancelling = (id) =>
  `select set_config('app.org_id', organization_id::text, true) from investigations where id = '${id}';
   select app.cancel_investigation('${id}');`

/**
 * Starts an investigation and keeps the AI engine waiting at its first step. The lock ends with `release`, or by itself
 * once this many connections of the worker have waited for it. With `cancel`, the investigation is cancelled in that
 * moment. Do not hold one for 10 seconds: the worker takes that for a failure.
 */
async function startHeld(engineer, incidentId, { connections = 1000, cancel = false } = {}) {
  let id
  let holding
  // Otherwise the engine could be faster than the lock.
  await compose(['pause', ENGINE])
  try {
    ;({ id } = await start(engineer, incidentId))
    holding = sql(`set local application_name = '${HOLDER}';
      select from investigations where id = '${id}' for no key update;
      do $$
      declare
        seen integer[] := '{}';
      begin
        for turn in 1..600 loop
          perform pg_stat_clear_snapshot();
          seen := array(select unnest(seen) union select w.pid from pg_stat_activity w
            where w.usename = 'opspilot_worker' and pg_backend_pid() = any(pg_blocking_pids(w.pid)));
          exit when cardinality(seen) >= ${connections};
          perform pg_sleep(0.05);
        end loop;
      end $$;
      ${cancel ? cancelling(id) : ''}`)
    // Looked at later. Until then, a failure must not end the script.
    holding.catch(() => {})
    await waitUntil('the investigation is locked', 10_000, async () => {
      const held = `select count(*) from pg_stat_activity where application_name = '${HOLDER}' and query like '%do $$%'`
      return (await sql(held)) === '1'
    })
  } finally {
    await compose(['unpause', ENGINE], { signal: AbortSignal.timeout(30_000), detached: true })
  }
  const waitForWorker = () =>
    waitUntil('the AI engine has the investigation', 60_000, async () => {
      const waiting = `select count(*) from pg_stat_activity w where w.usename = 'opspilot_worker' and ${isBlocked}`
      return (await sql(waiting)) !== '0'
    })
  const release = () => sql(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${HOLDER}'`)
  return { id, holding, waitForWorker, release }
}

/** Starts the AI engine in whatever state it is. */
async function startEngine() {
  // Detached, so that Ctrl+C does not reach docker either.
  const options = { signal: AbortSignal.timeout(90_000), detached: true }
  await compose(['unpause', ENGINE], options).catch(() => {}) // fails if it is not paused
  await compose(['up', '-d', '--no-deps', '--no-build', '--no-recreate', '--wait', ENGINE], options)
}

/** Cancels one that no worker has yet. */
async function cancelWaiting(engineer, incidentId) {
  await compose(['pause', ENGINE])
  try {
    const { id } = await start(engineer, incidentId)
    const answer = await call(engineer, 'POST', `investigations/${id}/cancel`, {})
    check('a waiting investigation is cancelled at once', answer.status === 200 && answer.json?.status === 'cancelled')
    return id
  } finally {
    await compose(['unpause', ENGINE], { signal: AbortSignal.timeout(30_000), detached: true })
  }
}

async function main(toRemove) {
  await readWebOrigin()
  const organizationId = await createOrganization('Smoke test of jobs', toRemove)
  const engineer = newPerson('engineer')
  const invited = ['--organization', organizationId, '--email', engineer.email]
  const joined = await join(engineer, secret('an invite token', await operator(['invite-admin', ...invited], TOKEN)))
  check('an admin joins', joined)
  const { incidentId } = await loadScenario(story, organizationId)

  const waiting = await cancelWaiting(engineer, incidentId)
  const cancelled = await startHeld(engineer, incidentId, { connections: 1, cancel: true })
  await cancelled.holding

  const killed = await startHeld(engineer, incidentId)
  await killed.waitForWorker()
  await compose(['kill', ENGINE])
  await killed.release()
  const left = await readState(killed.id)
  check('a killed AI engine leaves its job behind', left.job === 'running' && left.attempts === 1)
  await startEngine()

  // While the lease of the killed one runs out. The worker's second connection is the one that gives the job back.
  const stopped = await startHeld(engineer, incidentId, { connections: 2 })
  await stopped.waitForWorker()
  await compose(['stop', ENGINE])
  await stopped.holding
  const given = await readState(stopped.id)
  check('a stopped AI engine gives its job back', given.job === 'queued' && given.status === 'queued' && given.attempts === 0)
  await startEngine()

  const twice = await start(engineer, incidentId, 2)
  const statuses = twice.answers.map(({ status }) => status).sort()
  const isOne = new Set(twice.answers.map(({ json }) => json?.id)).size === 1
  check('two starts with one key give one investigation', isDeepStrictEqual(statuses, [200, 201]) && isOne)

  const expected = { killed: [killed.id, 2], stopped: [stopped.id, 1], 'started twice': [twice.id, 1] }
  for (const [name, [id, attempts]] of Object.entries(expected)) {
    let state
    await waitUntil(`the investigation that was ${name} ends`, 150_000, async () => {
      state = await readState(id)
      return FINISHED.includes(state.status)
    })
    const once = state.reports === 1 && state.ends === 1
    const isRight = state.status === 'completed' && state.job === 'succeeded' && once && state.attempts === attempts
    const found = isRight ? '' : ` (${JSON.stringify(state)})`
    check(`the investigation that was ${name} completes on attempt ${attempts}, with one report${found}`, isRight)
  }

  for (const [name, id, attempts] of [['waiting', waiting, 0], ['running', cancelled.id, 1]]) {
    const state = await readState(id)
    const isEmpty = state.reports === 0 && state.ends === 0
    const isRight = state.status === 'cancelled' && state.job === 'cancelled' && isEmpty && state.attempts === attempts
    check(`the investigation that was cancelled while ${name} still has no result`, isRight)
  }
  const late = await call(engineer, 'POST', `investigations/${killed.id}/cancel`, {})
  check('a finished investigation cannot be cancelled', refused(late, 409, 'investigation_finished'))
}

await run(
  async (toRemove) => {
    try {
      await main(toRemove)
    } finally {
      // Every Ctrl+C is ignored from here on, or the engine could stay stopped.
      for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => {})
      await startEngine()
    }
  },
  { limitMs: 300_000 },
)
