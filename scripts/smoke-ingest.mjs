// Proves on the running stack that a batch lands under the right organization and that secrets in it are
// nowhere in the database or the logs. Start the stack first with `pnpm stack:up`.
// Prints no secret, and removes what it stored.
import { spawn } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const API = 'http://127.0.0.1:3001/v1/ingestion'
const ROOT = join(import.meta.dirname, '..')
const LOGGING_SERVICES = ['api', 'ai-engine', 'postgres']
// Children first, which is the order to delete in.
const TABLES = [
  'metric_samples',
  'application_logs',
  'integration_credentials',
  'service_environments',
  'services',
  'organizations',
]
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const KEY = /^opk_[0-9a-f]{16}_([\w-]{43})$/

/** An error whose message is safe to print. */
class SafeError extends Error {}

const ctrlC = new AbortController()
const STOP_SIGNALS = ['SIGINT', 'SIGTERM']
// Only once, so that a second Ctrl+C stops the script at once, until it starts to clean up.
for (const name of STOP_SIGNALS) process.once(name, () => ctrlC.abort())
const working = AbortSignal.any([ctrlC.signal, AbortSignal.timeout(60_000)])

let failures = 0
function check(name, ok) {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
}

/** Runs `docker compose`. Its output can hold secrets, so it is returned and never printed. */
function compose(args, { input = '', signal = working, detached = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...args], { cwd: ROOT, signal, detached, windowsHide: true })
    const output = { stdout: [], stderr: [] }
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => output[name].push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new SafeError(`docker compose ${args[0]} failed with exit code ${code}`))
      resolve({ stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() })
    })
    // Without this, a command that stops early would crash the script.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function operator(args, expected) {
  // Finishes even after Ctrl+C, because an organization can only be removed once its ID is known.
  const options = { signal: AbortSignal.timeout(30_000), detached: true }
  const { stdout } = await compose(['run', '--rm', '-T', 'operator', ...args], options)
  const result = stdout.trim()
  if (!expected.test(result)) throw new SafeError(`The operator command ${args[0]} printed something unexpected`)
  return result
}

/** Runs SQL as the database admin, who sees every organization. */
async function sql(text, options) {
  const psql = ['psql', '-U', 'opspilot', '-d', 'opspilot', '-qAt', '-v', 'ON_ERROR_STOP=1', '--single-transaction']
  const { stdout } = await compose(['exec', '-T', 'postgres', ...psql], { ...options, input: text })
  return stdout.trim()
}

/** How many rows an organization has in each table. */
async function countRows(organizationId, options) {
  const counts = TABLES.map((table) => `'${table}', (select count(*) from ${table} where ${ownedBy(table, organizationId)})`)
  return JSON.parse(await sql(`select json_build_object(${counts.join(', ')})`, options))
}

function ownedBy(table, organizationId) {
  if (!UUID.test(organizationId)) throw new SafeError('Refusing to use an invalid organization ID')
  return `${table === 'organizations' ? 'id' : 'organization_id'} = '${organizationId}'`
}

async function send(path, key, body) {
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

const secrets = new Map()
function secret(name, value = randomBytes(16).toString('hex')) {
  secrets.set(name, value)
  return value
}

/** A random number that passes the check for payment cards. */
function cardNumber() {
  const digits = `4${String(randomInt(1e14)).padStart(14, '0')}`
  const sum = [...digits].reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 2 : 1)
    return total + (value > 9 ? value - 9 : value)
  }, 0)
  return digits + String((10 - (sum % 10)) % 10)
}

const marker = `smoke-${randomBytes(4).toString('hex')}`
const messages = [
  `password=${secret('a password')}`,
  `{"api_key":"${secret('a JSON API key')}","status":503}`,
  `Authorization: Bearer ${secret('a Bearer header')}`,
  `postgresql://app:${secret('a connection string')}@db/orders`,
  `using ${'sk_' + 'live_'}${secret('a known token')} now`,
  `session eyJ${secret('a JWT')}.eyJzdWIi.c2ln expired`,
  `-----BEGIN ${'PRIVATE'} KEY-----\n${secret('a private key')}\n-----END ${'PRIVATE'} KEY-----`,
  `user ${secret('an email address')}@example.com not found`,
  `card ${secret('a card number', cardNumber())} declined`,
  `insert into users (nickname) values ('${secret('an SQL statement')}')`,
  `GET https://shop.example/reset?code=${secret('a URL query')}`,
].map((text, index) => ({ marker: `${marker}-${index}-log`, text }))
const metricMarker = `${marker}-metric`

function logBatch() {
  const log = { timestamp: new Date().toISOString(), severity: 'error' }
  const records = messages.map((message) => ({ ...log, message: `${message.marker} ${message.text}` }))
  records[0].attributes = {
    'exception.message': `password=${secret('a password in an attribute')}`,
    'user.note': secret('an attribute that is not on the list'),
  }
  records.push({ ...log, message: 'refused', spanId: secret('a card number as a span ID', cardNumber()) })
  return { body: JSON.stringify({ records }), rejected: [{ index: messages.length, reason: 'invalid_span_id' }] }
}

function metricBatch() {
  const metric = { timestamp: new Date().toISOString(), name: 'http.server.duration', type: 'gauge', value: 12.5 }
  const attributes = { 'service.version': metricMarker, 'error.type': `token=${secret('a token in a metric')}` }
  const refused = { ...metric, name: `${'sk_' + 'live_'}${secret('a token as a metric name')}` }
  return {
    body: JSON.stringify({ records: [{ ...metric, unit: 'ms', attributes }, refused] }),
    rejected: [{ index: 1, reason: 'invalid_name' }],
  }
}

async function main(created) {
  // The containers' own clock, because the one on this computer can differ.
  const startedAt = await sql('select floor(extract(epoch from now()))')

  const createOrganization = async (name) => {
    const id = await operator(['create-organization', '--name', name], UUID)
    created.push(id)
    working.throwIfAborted()
    return id
  }
  const sender = await createOrganization('Ingestion smoke test')
  const bystander = await createOrganization('Ingestion smoke test, unused')
  const scope = ['--organization', sender, '--service', 'smoke-service', '--environment', 'smoke']
  const key = await operator(['create-credential', ...scope, '--capabilities', 'logs,metrics'], KEY)
  const keySecret = secret('the credential', KEY.exec(key)[1])
  // How the dump would show it if it were stored as bytes.
  secret('the credential as bytes', Buffer.from(keySecret, 'base64url').toString('hex'))

  const logs = logBatch()
  const logsAnswer = await send('logs', key, logs.body)
  const logsStored = { accepted: messages.length, rejected: logs.rejected }
  check('the log batch is accepted', logsAnswer.status === 202 && isDeepStrictEqual(logsAnswer.json, logsStored))

  const metrics = metricBatch()
  const metricsAnswer = await send('metrics', key, metrics.body)
  const metricsStored = { accepted: 1, rejected: metrics.rejected }
  check(
    'the metric batch is accepted',
    metricsAnswer.status === 202 && isDeepStrictEqual(metricsAnswer.json, metricsStored),
  )

  // Short, so that a parser that repeats its input would repeat all of it.
  const brokenAnswer = await send('logs', key, `{"a":${secret('a malformed body')}}`)
  check('a malformed body is refused', brokenAnswer.status === 400 && brokenAnswer.json?.error?.code === 'invalid_body')

  const one = { integration_credentials: 1, service_environments: 1, services: 1, organizations: 1 }
  const expected = { metric_samples: 1, application_logs: messages.length, ...one }
  check('the sending organization has exactly the expected rows', isDeepStrictEqual(await countRows(sender), expected))
  const none = { ...Object.fromEntries(TABLES.map((table) => [table, 0])), organizations: 1 }
  check('the other new organization has no rows', isDeepStrictEqual(await countRows(bystander), none))
  const owners = await sql(
    `select distinct organization_id from application_logs where message like '%${marker}%'
     union select distinct organization_id from metric_samples where attributes::text like '%${marker}%'`,
  )
  check('the batches are stored under the sending organization only', owners === sender)

  const { stdout: dump } = await compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'opspilot', '-d', 'opspilot'])
  const markers = [...messages.map((message) => message.marker), metricMarker]
  check('the search finds a harmless marker from every stored record', markers.every((text) => dump.includes(text)))

  const places = { 'the database': dump, 'the answers': [logsAnswer, metricsAnswer, brokenAnswer].map((a) => a.text).join() }
  for (const service of LOGGING_SERVICES) {
    const { stdout, stderr } = await compose(['logs', '--no-color', '--since', startedAt, service])
    places[`the ${service} logs`] = stdout + stderr
    // Without this, a search that finds nothing could mean that nothing was read.
    const control = await compose(['logs', '--no-color', '--tail', '10', service])
    check(`the ${service} logs can be read`, (control.stdout + control.stderr).trim() !== '')
  }
  for (const [place, text] of Object.entries(places)) {
    const searched = text.toLowerCase()
    const leaked = [...secrets].filter(([, value]) => searched.includes(value.toLowerCase())).map(([name]) => name)
    check(`none of ${secrets.size} secrets is in ${place}${leaked.length ? `, found ${leaked.join(', ')}` : ''}`, !leaked.length)
  }
}

/** Deletes the organizations this run created, by exact ID, and everything stored under them. */
async function cleanUp(created) {
  if (created.length === 0) return
  // Every Ctrl+C is ignored from here on. The time limits below still end the script.
  for (const name of STOP_SIGNALS) process.on(name, () => {})
  const problems = []
  for (const id of created) {
    try {
      await remove(id)
    } catch (error) {
      problems.push(`${id}: ${describe(error)}`)
    }
  }
  check(`the test organizations are removed${problems.length ? ` (${problems.join(', ')})` : ''}`, problems.length === 0)
}

async function remove(id) {
  // Detached, so that Ctrl+C does not reach docker either.
  const options = { signal: AbortSignal.timeout(30_000), detached: true }
  await sql(TABLES.map((table) => `delete from ${table} where ${ownedBy(table, id)};`).join('\n'), options)
  const left = await countRows(id, options)
  if (Object.values(left).some((count) => count !== 0)) throw new SafeError('some rows are left')
}

function describe(error) {
  if (ctrlC.signal.aborted) return 'interrupted'
  if (error instanceof SafeError) return error.message
  return error.cause?.code ?? error.code ?? error.name
}

const created = []
try {
  await main(created)
} catch (error) {
  const hint = ctrlC.signal.aborted ? '' : '. Is the stack running? Start it with pnpm stack:up'
  check(`the run was completed (${describe(error)})${hint}`, false)
} finally {
  await cleanUp(created)
}
process.exitCode = failures === 0 ? 0 : 1
