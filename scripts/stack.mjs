// What the scripts that use the running stack share.
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const API = 'http://127.0.0.1:3001/v1/ingestion'
const ROOT = join(import.meta.dirname, '..')
// Children first, which is the order to delete in.
const TABLES = [
  'hypothesis_evidence',
  'investigation_hypotheses',
  'investigation_evidence',
  'investigation_reports',
  'jobs',
  'investigations',
  'incidents',
  'metric_samples',
  'application_logs',
  'integration_credentials',
  'service_environments',
  'services',
  'organizations',
]
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export const KEY = /^opk_[0-9a-f]{16}_([\w-]{43})$/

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

export async function operator(args, expected) {
  working.throwIfAborted()
  // Finishes even after Ctrl+C, because an organization can only be removed once its ID is known.
  const options = { signal: AbortSignal.timeout(30_000), detached: true }
  const { stdout } = await compose(['run', '--rm', '-T', 'operator', ...args], options)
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

/** How many rows an organization has in each table. */
export async function countRows(organizationId, options) {
  const counts = TABLES.map((table) => `'${table}', (select count(*) from ${table} where ${ownedBy(table, organizationId)})`)
  return JSON.parse(await sql(`select json_build_object(${counts.join(', ')})`, options))
}

/** What `countRows` gives for an organization with rows in no other tables than these. */
export function onlyRows(counts) {
  return { ...Object.fromEntries(TABLES.map((table) => [table, 0])), organizations: 1, ...counts }
}

/** The SQL that removes an organization and everything stored under it. */
export function removalSql(organizationId) {
  // The locks wait for a batch or a result that is being saved right now, and refuse any later one. Otherwise
  // its rows could appear after their table was emptied, and the removal would fail.
  const locks = ['service_environments', 'investigations'].map(
    (table) => `select from ${table} where ${ownedBy(table, organizationId)} for update;`,
  )
  const deletes = TABLES.map((table) => `delete from ${table} where ${ownedBy(table, organizationId)};`)
  return [...locks, ...deletes].join(' ')
}

function ownedBy(table, organizationId) {
  if (!UUID.test(organizationId)) throw new SafeError('Refusing to use an invalid organization ID')
  return `${table === 'organizations' ? 'id' : 'organization_id'} = '${organizationId}'`
}

/** Sends a request body to the ingestion API. */
export async function send(path, key, body) {
  const response = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body,
    signal: working,
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    // The parser's message would repeat the text. The checks fail on the missing value.
  }
  return { status: response.status, text, json }
}

/** Runs a script's `main`, then removes the organizations left in the set it was given. Sets the exit code. */
export async function run(main, { limitMs }) {
  working = AbortSignal.any([ctrlC.signal, AbortSignal.timeout(limitMs)])
  const toRemove = new Set()
  try {
    await main(toRemove)
  } catch (error) {
    const needsHint = !ctrlC.signal.aborted && !(error instanceof CommandError)
    const hint = needsHint ? '. Is the stack running? Start it with pnpm stack:up' : ''
    const reason = ctrlC.signal.aborted ? 'interrupted' : describe(error)
    check(`the run was completed (${reason})${hint}`, false)
  } finally {
    await cleanUp(toRemove)
  }
  process.exitCode = failures === 0 ? 0 : 1
}

/** Deletes organizations by exact ID, and everything stored under them. */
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
  await sql(removalSql(id), options)
  const left = await countRows(id, options)
  if (Object.values(left).some((count) => count !== 0)) throw new SafeError('some rows are left')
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
