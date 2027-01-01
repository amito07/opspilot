// What the scripts that use the running stack share.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'

const API = 'http://127.0.0.1:3001/v1'
const ROOT = resolvePath(import.meta.dirname, '..')
const LAST_CHECKS_MS = 60_000
const LOGGING_SERVICES = ['api', 'web', 'ai-engine', 'postgres']
// Children first, which is the order to delete in.
const TABLES = [
  'audit_events',
  'identity.password_resets',
  'invites',
  'organization_members',
  'hypothesis_evidence',
  'hypothesis_reviews',
  'investigation_hypotheses',
  'investigation_evidence',
  'investigation_reports',
  'investigation_steps',
  'llm_calls',
  'jobs',
  'investigations',
  'incident_comments',
  'incidents',
  'ingestion_rejections',
  // In the order in which the removal of old days locks them, or the two could block each other.
  'metric_series',
  'metric_samples',
  'deployment_events',
  'application_logs',
  'ingestion_usage',
  'integration_credentials',
  'service_environments',
  'service_dependencies',
  'services',
  'organizations',
]
// These belong to people, who can be in several organizations. For each, the column that names the account.
const ACCOUNT_TABLES = {
  'identity.sessions': 'user_id',
  'identity.login_attempts': 'email_hash',
  'identity.users': 'id',
}
// The accounts that an organization's removal deletes too.
const LEAVING = 'leaving_accounts'
const ALL_TABLES = [...TABLES, ...Object.keys(ACCOUNT_TABLES)]
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const ACCOUNT = /^[0-9a-f-]{36} [0-9a-f]{64}$/
export const KEY = /^opk_[0-9a-f]{16}_([\w-]{43})$/
export const TOKEN = /^[\w-]{43}$/
// What an operator command says about its input. It holds no data.
const OPERATOR_REFUSAL = /^No organization has that ID$/
const COOKIE = /^(__Host-opspilot_session=([\w-]{43})); Path=\/; HttpOnly; Secure; SameSite=Lax$/

/** An error whose message is safe to print. */
export class SafeError extends Error {}

/** A sentence that a command printed about its own failure, such as a failed investigation. */
class CommandError extends SafeError {}

const ctrlC = new AbortController()
const STOP_SIGNALS = ['SIGINT', 'SIGTERM']
// Only once, so that a second Ctrl+C stops the script at once, until it starts to clean up.
for (const name of STOP_SIGNALS) process.once(name, () => ctrlC.abort())
let working = ctrlC.signal

let failures = 0
export function check(name, ok) {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
}

/**
 * Runs `docker compose`. Its output can hold secrets, so it is returned and never printed. If it fails, the error
 * has the first line of stderr that matches `safeLine`, so that must match only what is safe to print.
 */
export function compose(args, { input = '', signal = working, detached = false, safeLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...args], { cwd: ROOT, signal, detached, windowsHide: true })
    const output = { stdout: [], stderr: [] }
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => output[name].push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      const stdout = Buffer.concat(output.stdout).toString()
      const stderr = Buffer.concat(output.stderr).toString()
      if (code === 0) return resolve({ stdout, stderr })
      const line = safeLine && stderr.split(/\r?\n/).find((text) => safeLine.test(text))
      reject(line ? new CommandError(line) : new SafeError(`docker compose ${args[0]} failed with exit code ${code}`))
    })
    // Without this, a command that stops early would crash the script.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/**
 * Runs an operator command. Without its dependencies, because the stack is running already and setting up the database
 * again takes longer than the command.
 */
export async function operator(args, expected) {
  working.throwIfAborted()
  // Finishes even after Ctrl+C, because an organization can only be removed once its ID is known.
  const options = { signal: AbortSignal.timeout(30_000), detached: true, safeLine: OPERATOR_REFUSAL }
  const { stdout } = await compose(['run', '--rm', '--no-deps', '-T', 'operator', ...args], options)
  const result = stdout.trim()
  if (!expected.test(result)) throw new SafeError(`The operator command ${args[0]} printed something unexpected`)
  return result
}

/** Creates an organization and adds its ID to `toRemove`. */
export async function createOrganization(name, toRemove) {
  try {
    const id = await operator(['create-organization', '--name', name], UUID)
    toRemove.add(id)
    return id
  } catch (error) {
    // Printed here, because after Ctrl+C the run only says that it was interrupted. With a cause, docker was
    // stopped halfway. Without one, it never started.
    if (error.cause?.name === 'TimeoutError') {
      console.log(`NOTE create-organization took too long. It may have left an organization named "${name}" behind`)
    }
    throw error
  }
}

/** Runs SQL as the database admin, who sees every organization. */
export async function sql(text, options) {
  const psql = ['psql', '-U', 'opspilot', '-d', 'opspilot', '-qAt', '-v', 'ON_ERROR_STOP=1', '--single-transaction']
  const { stdout } = await compose(['exec', '-T', 'postgres', ...psql], { ...options, input: text })
  return stdout.trim()
}

/** How many rows an organization has in each table. An account counts for every organization it is in. */
export async function countRows(organizationId, options) {
  const members = `select user_id from organization_members where ${ownedBy('organization_members', organizationId)}`
  const conditions = {
    ...Object.fromEntries(TABLES.map((table) => [table, ownedBy(table, organizationId)])),
    ...ofAccounts(`select id, identity.email_hash(email) as email_hash from identity.users where id in (${members})`),
  }
  const counts = Object.entries(conditions).map(
    ([table, condition]) => `'${table}', (select count(*) from ${table} where ${condition})`,
  )
  return JSON.parse(await sql(`select json_build_object(${counts.join(', ')})`, options))
}

/**
 * What `countRows` gives for an organization with rows in no other tables than these. Without a number for the audit
 * log, it has one entry: the creation of the organization.
 */
export function onlyRows(counts) {
  return { ...Object.fromEntries(ALL_TABLES.map((table) => [table, 0])), organizations: 1, audit_events: 1, ...counts }
}

/**
 * The SQL that removes an organization, everything stored under it, and its members' accounts. An account that is
 * also in another organization stays.
 */
export function removalSql(organizationId) {
  const owned = (table) => ownedBy(table, organizationId)
  // The locks wait for a batch, a result, a joining member or a reset that is being saved right now, and refuse any
  // later one. Otherwise its rows could appear after their table was emptied, and the removal would fail.
  const locks = [
    ...['integration_credentials', 'service_environments', 'investigations'].map((table) => `select from ${table} where ${owned(table)} for update;`),
    // The same order as in the API: a new invite locks the organization, and an acceptance the invite.
    `select from organizations where ${owned('organizations')} for no key update;`,
    ...['invites', 'organization_members'].map((table) => `select from ${table} where ${owned(table)} for update;`),
  ]
  // Noted before the memberships are deleted, because afterwards nothing connects the accounts to the organization.
  const members = `select user_id from organization_members where ${owned('organization_members')}`
  const accounts = [
    `select from identity.users where id in (${members}) for update;`,
    `create temp table ${LEAVING} on commit drop as
      select u.id, identity.email_hash(u.email) as email_hash from identity.users u where u.id in (${members})
      and not exists (select from organization_members m where m.user_id = u.id
        and m.organization_id <> '${organizationId}');`,
  ]
  const deletes = [
    // Also the operator's links for these accounts, which name no organization.
    `delete from identity.password_resets where user_id in (select id from ${LEAVING});`,
    ...TABLES.filter((table) => table !== 'organizations').map((table) => `delete from ${table} where ${owned(table)};`),
    ...Object.entries(ofAccounts(`select * from ${LEAVING}`)).map(
      ([table, condition]) => `delete from ${table} where ${condition};`,
    ),
    `delete from organizations where ${owned('organizations')};`,
  ]
  return [...locks, ...accounts, ...deletes].join(' ').replace(/\s+/g, ' ')
}

/** For each table that belongs to people, the condition for the rows of these accounts: a query with id and email_hash. */
function ofAccounts(accounts) {
  return Object.fromEntries(
    Object.entries(ACCOUNT_TABLES).map(([table, column]) => {
      const key = column === 'email_hash' ? 'email_hash' : 'id'
      return [table, `${column} in (select ${key} from (${accounts}) a)`]
    }),
  )
}

/** The command that removes an organization, for a script that keeps one. */
export function removalCommand(organizationId) {
  return `docker compose exec -T postgres psql -U opspilot -d opspilot -q -c "${removalSql(organizationId)}"`
}

function ownedBy(table, organizationId) {
  if (!UUID.test(organizationId)) throw new SafeError('Refusing to use an invalid organization ID')
  return `${table === 'organizations' ? 'id' : 'organization_id'} = '${organizationId}'`
}

/** Sends a request to the API. */
export async function request(path, options) {
  const response = await fetch(`${API}/${path}`, { ...options, signal: working })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    // The parser's message would repeat the text. The checks fail on the missing value.
  }
  return { status: response.status, headers: response.headers, text, json }
}

/** Sends a request body to the ingestion API. */
export function send(path, key, body) {
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
  return request(`ingestion/${path}`, { method: 'POST', headers, body })
}

/** The containers' own clock in seconds, because the one on this computer can differ. */
export function readClock() {
  return sql('select floor(extract(epoch from now()))')
}

/** What each container has logged since then. */
export async function readLogs(since) {
  const logs = {}
  for (const service of LOGGING_SERVICES) {
    const { stdout, stderr } = await compose(['logs', '--no-color', '--since', since, service])
    logs[`the ${service} logs`] = stdout + stderr
    // Without this, a search that finds nothing could mean that nothing was read.
    const control = await compose(['logs', '--no-color', '--tail', '10', service])
    check(`the ${service} logs can be read`, (control.stdout + control.stderr).trim() !== '')
  }
  return logs
}

/** Checks that no secret is in any of these texts. `secrets` has a name for each value, and only that is printed. */
export function checkForLeaks(secrets, places) {
  for (const [place, text] of Object.entries(places)) {
    const searched = text.toLowerCase()
    const leaked = [...secrets].filter(([, value]) => searched.includes(value.toLowerCase())).map(([name]) => name)
    check(`none of ${secrets.size} secrets is in ${place}${leaked.length ? `, found ${leaked.join(', ')}` : ''}`, !leaked.length)
  }
}

export const secrets = new Map()
/** Remembers a value that must not be in any log. The number keeps two with the same name apart. */
export function secret(name, value) {
  if (value) secrets.set(`${name} (${secrets.size + 1})`, value)
  return value
}

export function newPassword() {
  return secret('a password', randomBytes(16).toString('hex'))
}

export function newPerson(name) {
  const email = secret('an email', `${name}-${randomBytes(8).toString('hex')}@example.com`)
  return { name: `Smoke ${name}`, email, password: newPassword(), cookie: undefined, hasAccount: false }
}

// Set by `readWebOrigin`.
let webOrigin

/** Asks the running API which website it accepts changes from. Run this before the first `call`. */
export async function readWebOrigin() {
  webOrigin = (await compose(['exec', '-T', 'api', 'printenv', 'WEB_ORIGIN'])).stdout.trim()
  return webOrigin
}

/** Sends a request as this person, and keeps the session cookie that comes back, as a browser would. */
export async function call(person, method, path, body, { origin = webOrigin, headers: extra } = {}) {
  const headers = { ...extra }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (person?.cookie) headers.Cookie = person.cookie
  if (method !== 'GET' && origin) headers.Origin = origin
  const answer = await request(path, { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const [, cookie, token] = COOKIE.exec(answer.headers.getSetCookie()[0] ?? '') ?? []
  if (cookie && person) {
    person.cookie = cookie
    secret('a session cookie', token)
  }
  return { ...answer, gaveCookie: cookie !== undefined, code: answer.json?.error?.code }
}

export function refused(answer, status, code) {
  return answer.status === status && answer.code === code
}

/** Accepts an invite as somebody without an account. */
export async function join(person, token) {
  const { name, password } = person
  const { status, gaveCookie } = await call(person, 'POST', `invites/${token}/accept`, { name, password })
  person.hasAccount = status === 200
  return person.hasAccount && gaveCookie
}

export async function invite(admin, email, role) {
  const { status, json } = await call(admin, 'POST', 'invites', { email, role })
  const token = secret('an invite token', json?.token)
  return { id: json?.id, token, ok: status === 201 && TOKEN.test(token) }
}

/**
 * Runs a script's `main`, then removes the organizations left in the set it was given. Sets the exit code.
 * `lastChecks` runs before the removal, also if `main` failed or took too long, but not after Ctrl+C.
 */
export async function run(main, { limitMs, lastChecks }) {
  const toRemove = new Set()
  try {
    await attempt('the run was', () => main(toRemove), limitMs)
    // With a time limit of its own, because `main` may have used up the first one.
    if (lastChecks && !ctrlC.signal.aborted) await attempt('the last checks were', lastChecks, LAST_CHECKS_MS)
  } finally {
    await cleanUp(toRemove)
  }
  process.exitCode = failures === 0 ? 0 : 1
}

/** Runs a part of a script. If it throws, that is one failed check. */
async function attempt(name, work, limitMs) {
  working = AbortSignal.any([ctrlC.signal, AbortSignal.timeout(limitMs)])
  try {
    await work()
  } catch (error) {
    const needsHint = !ctrlC.signal.aborted && !(error instanceof CommandError)
    const hint = needsHint ? '. Is the stack running? Start it with pnpm stack:up' : ''
    const reason = ctrlC.signal.aborted ? 'interrupted' : describe(error)
    check(`${name} completed (${reason})${hint}`, false)
  }
}

/** Deletes organizations by exact ID, with everything stored under them and the accounts that are only in them. */
async function cleanUp(toRemove) {
  if (toRemove.size === 0) return
  // Every Ctrl+C is ignored from here on. The time limits below still end the script.
  for (const name of STOP_SIGNALS) process.on(name, () => {})
  const problems = []
  for (const id of toRemove) {
    try {
      await remove(id)
    } catch (error) {
      problems.push(`${id}: ${describe(error)}`)
    }
  }
  // With the number, because the demo can keep one.
  const removed = toRemove.size === 1 ? '1 test organization is removed' : `${toRemove.size} test organizations are removed`
  check(`${removed}${problems.length ? ` (${problems.join(', ')})` : ''}`, problems.length === 0)
}

async function remove(id) {
  // Detached, so that Ctrl+C does not reach docker either.
  const options = { signal: AbortSignal.timeout(30_000), detached: true }
  // The accounts are listed before the end, because nothing connects them to the organization later.
  const listAccounts = `select id || ' ' || encode(email_hash, 'hex') from ${LEAVING};`
  const output = await sql(`${removalSql(id)} ${listAccounts}`, options)
  const accounts = output.split(/\r?\n/).filter((line) => ACCOUNT.test(line)).map((line) => line.split(' '))

  const left = Object.values(await countRows(id, options))
  if (accounts.length > 0) {
    const values = accounts.map(([userId, hash]) => `('${userId}'::uuid, '\\x${hash}'::bytea)`).join(', ')
    const conditions = Object.entries(ofAccounts(`select * from (values ${values}) v (id, email_hash)`))
    const counts = conditions.map(([table, condition]) => `(select count(*) from ${table} where ${condition})`)
    left.push(Number(await sql(`select ${counts.join(' + ')}`, options)))
  }
  if (left.some((count) => count !== 0)) throw new SafeError('some rows are left')
}

function describe(error) {
  if (error instanceof SafeError) return error.message
  if (isTimeout(error)) return 'it took too long'
  return error.cause?.code ?? error.code ?? error.name
}

function isTimeout(error) {
  // A stopped docker command has the reason as its cause.
  return [error.name, error.cause?.name].includes('TimeoutError')
}
