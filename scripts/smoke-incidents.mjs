// Proves on the running stack that people take an incident from its creation to its end, that each change leaves one
// entry in the audit log, and that no other organization sees any of it. Start the stack first with `pnpm stack:up`.
// Works with the real and the fake model, so it checks nothing that depends on what the model writes.
// Prints no email, password, token, cookie or key, and removes what it stored.
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { findWindow, sendTelemetry } from '../simulator/load.mjs'
import story from '../simulator/scenarios/inc-001.mjs'
import {
  call,
  check,
  checkForLeaks,
  compose,
  countRows,
  createOrganization,
  invite,
  join,
  KEY,
  newPerson,
  onlyRows,
  operator,
  readClock,
  readLogs,
  readWebOrigin,
  refused,
  run,
  secret,
  secrets,
  send,
  TOKEN,
} from './stack.mjs'

const POLL_MS = 2000
const POLL_LIMIT_MS = 90_000
const FINISHED = ['completed', 'inconclusive', 'failed', 'cancelled']

// In every text that a person writes here. It is stored, and must be in no log.
const marker = `smoke-${randomBytes(4).toString('hex')}`
const planted = new Map()

// What the search for secrets at the end needs, also if the run fails before that.
let startedAt
/** Answers that must not hold a planted password, by their name. */
const shownTexts = {}
/** Texts that the API said it stored. */
const storedTexts = []

/** A text with a password in it, and what must be stored of it. */
function plant(where) {
  const password = secret(`a password in ${where}`, randomBytes(16).toString('hex'))
  planted.set(`a password in ${where}`, password)
  return { sent: `${marker} ${where} password=${password}`, stored: `${marker} ${where} password=[redacted:secret]` }
}

/** What the audit log must hold, the oldest first. */
const changes = []
function expectChange(action, actor, targetId, details = {}, incidentId = null) {
  changes.push({ action, actor, targetId, incidentId, details })
}

const OPERATOR = { type: 'operator', id: null, name: null, email: null }
const SYSTEM = { type: 'system', id: null, name: null, email: null }
function user({ id, name, email }) {
  return { type: 'user', id, name, email }
}

async function readUserId(person) {
  return (await call(person, 'GET', 'auth/me')).json?.user?.id
}

/** An organization with an admin, who joins with the operator's invite. */
async function setUpOrganization(name, admin, toRemove) {
  const id = await createOrganization(name, toRemove)
  const options = ['--organization', id, '--email', admin.email]
  const token = secret('an invite token', await operator(['invite-admin', ...options], TOKEN))
  const joined = await join(admin, token)
  admin.id = await readUserId(admin)
  return { id, joined }
}

async function addMember(admin, person, role) {
  const { id: inviteId, token, ok } = await invite(admin, person.email, role)
  const joined = ok && (await join(person, token))
  person.id = await readUserId(person)
  const details = { role, email: person.email }
  expectChange('invite.created', user(admin), inviteId, details)
  expectChange('invite.accepted', user(person), inviteId, details)
  return joined
}

async function createCredential(admin, service) {
  const environment = service?.environments?.[0]
  const body = { environmentId: environment?.id, capabilities: ['logs', 'metrics'], expiresInDays: 1 }
  const { status, json } = await call(admin, 'POST', `services/${service?.id}/credentials`, body)
  const [, keySecret] = KEY.exec(json?.key) ?? []
  secret('the credential', keySecret)
  // How the dump would show it if it were stored as bytes.
  secret('the credential as bytes', keySecret && Buffer.from(keySecret, 'base64url').toString('hex'))
  check('the admin creates a credential', status === 201 && keySecret !== undefined && json.status === 'active')
  const { capabilities } = body
  const details = { serviceId: service?.id, environmentId: environment?.id, capabilities, expiresAt: json?.expiresAt }
  expectChange('credential.created', user(admin), json?.id, details)
  return json
}

/** Two requests with one key at the same moment, as from a client that sends again. */
async function startTwice(engineer, incidentId) {
  const headers = { 'Idempotency-Key': randomUUID() }
  const start = () => call(engineer, 'POST', `incidents/${incidentId}/investigations`, {}, { headers })
  const answers = await Promise.all([start(), start()])
  const { json } = await call(engineer, 'GET', `incidents/${incidentId}`)
  const id = json?.investigations?.[0]?.id
  check(
    'two starts with one key give one investigation',
    isDeepStrictEqual(answers.map(({ status }) => status).sort(), [200, 201]) &&
      id !== undefined &&
      answers.every((answer) => answer.json?.id === id) &&
      json.investigations.length === 1 &&
      json.status === 'investigating',
  )
  return id
}

/** Its last known state, also when the time is up. */
async function waitForEnd(person, investigationId) {
  const deadline = Date.now() + POLL_LIMIT_MS
  for (;;) {
    const { json } = await call(person, 'GET', `investigations/${investigationId}`)
    if (!json?.status || FINISHED.includes(json.status) || Date.now() > deadline) return json
    await sleep(POLL_MS)
  }
}

async function readReport(viewer, investigationId, isInconclusive) {
  const { status, text, json } = await call(viewer, 'GET', `investigations/${investigationId}/report`)
  if (status === 200) shownTexts['the report'] = text
  const { hypotheses = [], evidence = [] } = json ?? {}
  const labels = evidence.map(({ label }) => label)
  check(
    'the viewer reads the report, and every label that it cites is in the evidence',
    status === 200 &&
      evidence.length > 0 &&
      (hypotheses.length === 0) === isInconclusive &&
      hypotheses.every(({ supports, contradicts }) => supports.length + contradicts.length > 0) &&
      [
        ...hypotheses.flatMap(({ supports, contradicts }) => [...supports, ...contradicts]),
        ...json.observations.map((observation) => observation.evidence),
      ].every((label) => labels.includes(label)),
  )
  const opened = []
  for (const item of evidence) {
    const answer = await call(viewer, 'GET', `investigations/${investigationId}/evidence/${item.id}`)
    const { id, label, source, summary, recordCount, sourceIds } = answer.json ?? {}
    opened.push(isDeepStrictEqual({ id, label, source, summary, recordCount }, item) && sourceIds.length > 0)
  }
  check(`the viewer opens each of the ${evidence.length} evidence items`, opened.length > 0 && opened.every(Boolean))
  // Without a default, so that a report that was not read does not look like one without a hypothesis.
  return { hypotheses: json?.hypotheses, evidence }
}

async function reviewHypothesis({ engineer, viewer }, { incidentId, investigationId, hypothesis }) {
  const note = plant('a review note')
  const path = `hypotheses/${hypothesis.id}/reviews`
  const { status, json } = await call(engineer, 'POST', path, { decision: 'accepted', note: note.sent })
  const { json: report } = await call(viewer, 'GET', `investigations/${investigationId}/report`)
  check(
    'the engineer reviews a hypothesis, and the viewer sees it in the report without the password',
    status === 201 &&
      json.decision === 'accepted' &&
      json.note === note.stored &&
      json.reviewer.name === engineer.name &&
      isDeepStrictEqual(report?.hypotheses?.find(({ id }) => id === hypothesis.id)?.reviews, [json]),
  )
  const details = { decision: 'accepted', investigationId }
  expectChange('hypothesis.reviewed', user(engineer), hypothesis.id, details, incidentId)
}

async function changeStatus(engineer, incidentId, from, to) {
  const { status, json } = await call(engineer, 'PATCH', `incidents/${incidentId}`, { status: to })
  check(`the engineer sets the incident to ${to}`, status === 200 && json.status === to)
  expectChange('incident.status_changed', user(engineer), incidentId, { from, to }, incidentId)
}

/** The control for `checkShutOut`: the same IDs work for the organization's own admin. */
async function checkOwnAccess(admin, { service, credential }) {
  const found = await call(admin, 'GET', `services/${service.id}`)
  const listed = await call(admin, 'GET', `services/${service.id}/credentials`)
  check(
    'the admin of the first organization reads the service and its credentials',
    found.status === 200 &&
      found.json?.id === service.id &&
      listed.status === 200 &&
      isDeepStrictEqual(listed.json?.credentials?.map(({ id }) => id), [credential.id]),
  )
}

/** Everything that an admin of another organization tries gives the answer for something that does not exist. */
async function checkShutOut(outsider, { service, credential, incidentId, investigationId, evidenceId, hypothesisId }) {
  const environmentId = service.environments[0].id
  const headers = { 'Idempotency-Key': randomUUID() }
  const window = { from: '2026-12-28T10:00:00Z', to: '2026-12-28T10:30:00Z' }
  const routes = [
    ['GET', `services/${service.id}`],
    ['PATCH', `services/${service.id}`, { name: 'taken-over' }],
    ['POST', `services/${service.id}/environments`, { name: 'taken-over' }],
    ['GET', `services/${service.id}/credentials`],
    ['POST', `services/${service.id}/credentials`, { environmentId, capabilities: ['logs'] }],
    ['POST', `credentials/${credential.id}/revoke`],
    ['POST', 'incidents', { environmentId, title: 'Not mine', severity: 'sev4', ...window }],
    ['GET', `incidents/${incidentId}`],
    ['PATCH', `incidents/${incidentId}`, { status: 'open' }],
    ['GET', `incidents/${incidentId}/timeline`],
    ['POST', `incidents/${incidentId}/comments`, { body: 'Not mine' }],
    ['POST', `incidents/${incidentId}/investigations`, {}, { headers }],
    ['GET', `investigations/${investigationId}`],
    ['GET', `investigations/${investigationId}/report`],
    ['GET', `investigations/${investigationId}/evidence/${evidenceId}`],
    ...(hypothesisId ? [['POST', `hypotheses/${hypothesisId}/reviews`, { decision: 'rejected' }]] : []),
  ]
  const wrong = []
  for (const [method, path, body, options] of routes) {
    if (!refused(await call(outsider, method, path, body, options), 404, 'not_found')) {
      wrong.push(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`)
    }
  }
  const exceptions = wrong.length ? `, except at ${wrong.join(', ')}` : ''
  check(`the admin of the second organization gets 404 on ${routes.length} routes${exceptions}`, !wrong.length)

  const [services, incidents] = [await call(outsider, 'GET', 'services'), await call(outsider, 'GET', 'incidents')]
  check(
    'that admin sees no service and no incident',
    isDeepStrictEqual([services.json, incidents.json], [{ services: [] }, { incidents: [], nextCursor: null }]),
  )
}

async function checkTimeline(viewer, incidentId, comment) {
  const { status, text, json } = await call(viewer, 'GET', `incidents/${incidentId}/timeline?limit=100`)
  const entries = json?.entries?.toReversed().map(({ action, actor, targetId, details, ...rest }) => {
    return { action, actor, targetId, details, ...('comment' in rest ? { comment: rest.comment } : {}) }
  })
  const expected = changes
    .filter((change) => change.incidentId === incidentId)
    .map(({ action, actor: { type, name }, targetId, details }) => {
      return { action, actor: { type, name }, targetId, details, ...(action === 'incident.commented' ? { comment } : {}) }
    })
  check(
    `the viewer sees all ${expected.length} steps of the incident in order, without an email`,
    status === 200 && isDeepStrictEqual(entries, expected) && !text.includes('@'),
  )
  if (status === 200) shownTexts['the timeline'] = text
}

async function checkAuditLog({ admin, engineer, viewer }) {
  const { status, json } = await call(admin, 'GET', 'audit-events?limit=100')
  const events = json?.events?.toReversed().map(({ action, actor, targetId, incidentId, details }) => {
    return { action, actor, targetId, incidentId, details }
  })
  check(
    `the audit log has exactly one entry for each of the ${changes.length} changes`,
    status === 200 && json.nextCursor === null && isDeepStrictEqual(events, changes),
  )
  const answers = [await call(engineer, 'GET', 'audit-events'), await call(viewer, 'GET', 'audit-events')]
  check('neither the engineer nor the viewer can read it', answers.every((answer) => refused(answer, 403, 'forbidden')))
}

/** Runs before the clean-up, also after a run that failed early, and then checks only what exists by then. */
async function searchForLeaks() {
  // Then the run has made nothing that could leak.
  if (startedAt === undefined) return
  checkForLeaks(planted, shownTexts)
  // The texts are no secrets, but no log may have them either.
  checkForLeaks(new Map([...secrets, ['a text by a person', marker]]), await readLogs(startedAt))
  const { stdout: dump } = await compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'opspilot', '-d', 'opspilot'])
  if (storedTexts.length > 0) {
    check('the search finds the stored texts in the database', storedTexts.every((text) => dump.includes(text)))
  }
  // Emails are stored as they are, everything else only as a hash or not at all.
  const hidden = new Map([...secrets].filter(([name]) => !name.startsWith('an email')))
  checkForLeaks(hidden, { 'the database': dump })
}

async function main(toRemove) {
  await readWebOrigin()
  startedAt = await readClock()
  const [admin, engineer, viewer, outsider] = ['admin', 'engineer', 'viewer', 'outsider'].map(newPerson)

  const first = await setUpOrganization('Incident smoke test', admin, toRemove)
  expectChange('organization.created', OPERATOR, first.id)
  // The operator command does not print the ID of the invite. The log must name the same one twice.
  const { json: log } = await call(admin, 'GET', 'audit-events')
  const inviteId = log?.events?.[0]?.targetId
  const inviteDetails = { role: 'admin', email: admin.email }
  expectChange('invite.created', OPERATOR, inviteId, inviteDetails)
  expectChange('invite.accepted', user(admin), inviteId, inviteDetails)
  const others = [await addMember(admin, engineer, 'engineer'), await addMember(admin, viewer, 'viewer')]
  check('an admin, an engineer and a viewer join the first organization', first.joined && others.every(Boolean))
  const second = await setUpOrganization('Incident smoke test, second', outsider, toRemove)
  check('an admin joins the second organization', second.joined)

  const place = { name: story.service, environments: ['production'] }
  const { status: serviceStatus, json: service } = await call(admin, 'POST', 'services', place)
  const environment = service?.environments?.[0]
  check('the admin creates a service with an environment', serviceStatus === 201 && environment?.name === 'production')
  expectChange('service.created', user(admin), service?.id, place)
  const credential = await createCredential(admin, service)
  const { start, end } = await findWindow(credential?.key)
  const telemetry = story.tell(start)[story.service]
  const { logs, metrics } = await sendTelemetry(credential?.key, telemetry)
  check(`all ${logs} logs and ${metrics} metrics are accepted`, true)

  const title = plant('an incident title')
  const window = { from: new Date(start).toISOString(), to: new Date(end).toISOString() }
  const about = { environmentId: environment?.id, title: title.sent, severity: 'sev2', ...window }
  const { status: incidentStatus, json: incident } = await call(engineer, 'POST', 'incidents', about)
  check(
    'the engineer creates an incident, and its title is stored without the password',
    incidentStatus === 201 && incident.number === 1 && incident.status === 'open' && incident.title === title.stored,
  )
  if (incident?.title === title.stored) storedTexts.push(title.stored)
  // Without one, every later check would only repeat this failure.
  if (incidentStatus !== 201) return
  const incidentId = incident.id
  expectChange('incident.created', user(engineer), incidentId, { number: 1, severity: 'sev2' }, incidentId)

  const investigationId = await startTwice(engineer, incidentId)
  expectChange('investigation.started', user(engineer), investigationId, {}, incidentId)
  const toInvestigating = { from: 'open', to: 'investigating' }
  expectChange('incident.status_changed', user(engineer), incidentId, toInvestigating, incidentId)

  const investigation = await waitForEnd(engineer, investigationId)
  const outcome = investigation?.status
  const hasReport = outcome === 'completed' || outcome === 'inconclusive'
  // Both are names from a fixed list, so they are safe to print.
  const reason = hasReport ? '' : ` (${[outcome, investigation?.errorCode].filter(Boolean).join(', ') || 'unknown'})`
  check(`the investigation ends with a report${reason}`, hasReport)
  if (!hasReport) return
  expectChange('investigation.finished', SYSTEM, investigationId, { status: outcome }, incidentId)

  const report = await readReport(viewer, investigationId, outcome === 'inconclusive')
  const hypothesis = report.hypotheses?.[0]
  if (hypothesis) await reviewHypothesis({ engineer, viewer }, { incidentId, investigationId, hypothesis })
  else if (report.hypotheses) console.log('NOTE the model found no hypothesis, so none is reviewed')

  const comment = plant('a comment')
  const commented = await call(engineer, 'POST', `incidents/${incidentId}/comments`, { body: comment.sent })
  check(
    'the engineer comments, and the comment is stored without the password',
    commented.status === 201 && commented.json.body === comment.stored,
  )
  if (commented.json?.body === comment.stored) storedTexts.push(comment.stored)
  expectChange('incident.commented', user(engineer), commented.json?.id, {}, incidentId)

  await changeStatus(engineer, incidentId, 'investigating', 'resolved')
  await changeStatus(engineer, incidentId, 'resolved', 'closed')
  const headers = { 'Idempotency-Key': randomUUID() }
  const late = await call(engineer, 'POST', `incidents/${incidentId}/investigations`, {}, { headers })
  check('a closed incident cannot be investigated', refused(late, 409, 'incident_closed'))

  await checkTimeline(viewer, incidentId, comment.stored)

  // Before the credential is revoked, so that a revocation by the outsider would show.
  const evidenceId = report.evidence[0]?.id
  const own = { service, credential, incidentId, investigationId, evidenceId, hypothesisId: hypothesis?.id }
  await checkOwnAccess(admin, own)
  await checkShutOut(outsider, own)

  const [record] = telemetry.logs
  const sendOne = () => send('logs', credential.key, JSON.stringify({ records: [record] }))
  check('the credential works until it is revoked', (await sendOne()).status === 202)
  const revoked = await call(admin, 'POST', `credentials/${credential.id}/revoke`)
  check('the admin revokes the credential', revoked.status === 200 && revoked.json.status === 'revoked')
  const revokedDetails = { serviceId: service.id, environmentId: environment.id }
  expectChange('credential.revoked', user(admin), credential.id, revokedDetails)
  const refusal = await sendOne()
  check('sending with it is refused', refusal.status === 401 && refusal.json?.error?.code === 'invalid_credential')

  await checkAuditLog({ admin, engineer, viewer })
  // The audit log has the organization, and the invite with its acceptance. None of the refused requests is in it.
  const inSecond = { organization_members: 1, invites: 1, 'identity.users': 1, 'identity.sessions': 1, audit_events: 3 }
  check(
    'the second organization has exactly the expected rows',
    isDeepStrictEqual(await countRows(second.id), onlyRows(inSecond)),
  )
}

// The investigation alone may take 90 seconds.
await run(main, { limitMs: 180_000, lastChecks: searchForLeaks })
