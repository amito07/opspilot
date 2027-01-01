import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { Pool } from 'pg'
import { OPERATOR } from '../audit/audit.js'
import { CAPABILITIES, type Capability } from '../credentials/capabilities.js'
import { expiryAfter, isExpiryDays } from '../credentials/credentials.service.js'
import { TenantDatabase, UUID } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { readEmail, readSlug } from '../http/input.js'
import {
  checkWindow,
  cleanTitle,
  createIncident,
  findPlace,
  SEVERITIES,
  type Severity,
  startInvestigation,
} from '../incidents/incidents.js'
import { formatReport, loadInvestigation } from '../incidents/report.js'
import { toMilliseconds } from '../ingestion/records.js'
import { createInvite } from '../members/invites.service.js'
import { createOperatorReset } from '../members/password-resets.service.js'
import { addDependency, createCredential, createOrganization } from './operator.js'

const COMMANDS = {
  'create-organization': ['name'],
  'invite-admin': ['organization', 'email'],
  'reset-password': ['email'],
  'create-credential': ['organization', 'service', 'environment', 'capabilities', 'expires-in-days'],
  'add-dependency': ['organization', 'service', 'depends-on'],
  'create-incident': ['organization', 'service', 'environment', 'title', 'severity', 'from', 'to'],
  'start-investigation': ['organization', 'incident'],
  'show-report': ['organization', 'investigation', 'wait'],
}
type Command = keyof typeof COMMANDS

// The options that take no value.
const FLAGS = ['wait']

interface Waiting {
  intervalMs: number
  limitMs: number
}

/** Runs one command and returns the only thing to print: the new ID, key or link token, the report, or what was done. */
export async function main(
  args: string[],
  env: NodeJS.ProcessEnv,
  waiting: Waiting = { intervalMs: 1000, limitMs: 180_000 },
): Promise<string> {
  const run = readCommand(args, waiting)
  const connectionString = env.MIGRATOR_DATABASE_URL?.trim()
  if (!connectionString) throw new Error('MIGRATOR_DATABASE_URL is required')

  const pool = new Pool({ connectionString })
  try {
    return await run(new TenantDatabase(pool), pool)
  } finally {
    await pool.end()
  }
}

/** Checks the arguments, so that a mistake is reported before anything connects. */
function readCommand(
  [command, ...rest]: string[],
  waiting: Waiting,
): (tenants: TenantDatabase, pool: Pool) => Promise<string> {
  if (!isCommand(command)) {
    throw new Error(`Unknown command. Use ${Object.keys(COMMANDS).join(' or ')}`)
  }
  const { values, positionals } = readOptions(command, rest)
  // Not repeated back, in case it is a secret pasted in the wrong place.
  if (positionals.length > 0) throw new Error('Unexpected argument. Put quotes around a value with spaces')

  const required = (name: string) => {
    const value = values[name]
    if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`)
    return value
  }

  if (command === 'create-organization') {
    const name = required('name')
    return (tenants) => createOrganization(tenants, name)
  }

  if (command === 'reset-password') {
    const email = readEmail(required('email'))
    return (_tenants, pool) => createOperatorReset(pool, email)
  }

  const organizationId = required('organization')
  if (command === 'invite-admin') {
    const email = readEmail(required('email'))
    return async (tenants) => {
      const { token } = await createInvite(tenants, { organizationId, email, role: 'admin', createdBy: null })
      return token
    }
  }
  if (command === 'start-investigation') {
    const incidentId = readId('incident', required('incident'))
    const input = { organizationId, incidentId, actor: OPERATOR, idempotencyKey: null }
    return async (tenants) => (await startInvestigation(tenants, input)).id
  }
  if (command === 'show-report') {
    const investigationId = readId('investigation', required('investigation'))
    return (tenants) => showReport(tenants, { organizationId, investigationId }, values.wait ? waiting : undefined)
  }
  if (command === 'add-dependency') {
    const service = readName('service', required('service'))
    const dependsOn = readName('depends-on', required('depends-on'))
    return async (tenants) => {
      await addDependency(tenants, { organizationId, service, dependsOn })
      return `${service} depends on ${dependsOn}`
    }
  }
  if (command === 'create-incident') {
    const place = {
      service: readName('service', required('service')),
      environment: readName('environment', required('environment')),
    }
    const input = {
      organizationId,
      title: required('title'),
      severity: readSeverity(required('severity')),
      from: readTime('from', required('from')),
      to: readTime('to', required('to')),
      actor: OPERATOR,
    }
    // `createIncident` checks these too, but only after the search for the environment has connected.
    cleanTitle(input.title)
    checkWindow(input.from, input.to)
    return async (tenants) => {
      const environmentId = await tenants.run(organizationId, (trx) => findPlace(trx, place))
      return createIncident(tenants, { ...input, environmentId })
    }
  }

  const input = {
    organizationId,
    service: readName('service', required('service')),
    environment: readName('environment', required('environment')),
    capabilities: readCapabilities(required('capabilities')),
    expiresAt: values['expires-in-days'] === undefined ? undefined : readExpiry(required('expires-in-days')),
  }
  return (tenants) => createCredential(tenants, input)
}

function readOptions(command: Command, args: string[]) {
  const names = COMMANDS[command]
  try {
    return parseArgs({
      args,
      options: Object.fromEntries(
        names.map((name) => [name, { type: FLAGS.includes(name) ? 'boolean' : 'string' } as const]),
      ),
      allowPositionals: true,
    })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION')) throw error
    // Node's error repeats the option, which may be a secret pasted in the wrong place, so it is not the cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Unknown option. ${command} accepts ${names.map((name) => `--${name}`).join(', ')}`)
  }
}

function isCommand(command: string | undefined): command is Command {
  return command !== undefined && Object.hasOwn(COMMANDS, command)
}

async function showReport(
  tenants: TenantDatabase,
  input: { organizationId: string; investigationId: string },
  waiting: Waiting | undefined,
): Promise<string> {
  const deadline = Date.now() + (waiting?.limitMs ?? 0)
  let investigation = await loadInvestigation(tenants, input)
  while (waiting && ['queued', 'running'].includes(investigation.status)) {
    if (Date.now() >= deadline) throw new Error(`The investigation is still ${investigation.status}`)
    await sleep(waiting.intervalMs)
    investigation = await loadInvestigation(tenants, input)
  }
  const text = formatReport(investigation)
  if (investigation.status === 'failed') throw new Error(text)
  return text
}

// The API's rule, with the option's name in the message.
function readName(option: string, name: string): string {
  try {
    return readSlug(name, option)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    throw new Error(`--${error.message}`, { cause: error })
  }
}

// Checked here, because Postgres repeats a malformed ID in its error.
function readId(option: string, id: string): string {
  if (!UUID.test(id)) throw new Error(`--${option} must be a valid ID`)
  return id
}

function readSeverity(name: string): Severity {
  const severity = SEVERITIES.find((known) => known === name)
  if (!severity) throw new Error(`--severity must be one of ${SEVERITIES.join(', ')}`)
  return severity
}

function readTime(option: string, text: string): Date {
  const time = toMilliseconds(text)
  if (time === null) {
    throw new Error(`--${option} must be a time with a zone, such as 2026-12-29T10:00:00Z or 2026-12-29T12:00:00+02:00`)
  }
  return new Date(time)
}

function readCapabilities(list: string): Capability[] {
  const names = list.split(',')
  if (!names.every((name): name is Capability => (CAPABILITIES as readonly string[]).includes(name))) {
    throw new Error(`--capabilities must be a comma-separated list of ${CAPABILITIES.join(', ')}`)
  }
  return names
}

function readExpiry(days: string): Date {
  // Only plain digits, so that nothing like 1e3 or 0x10 counts as a number.
  if (!/^[1-9][0-9]*$/.test(days) || !isExpiryDays(Number(days))) {
    throw new Error('--expires-in-days must be a whole number of days from 1 to 99999')
  }
  return expiryAfter(Number(days))
}

/** What to print about a failure. An unreachable database gives an error with a code and an empty message. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'The command failed'
  if (error.message) return error.message
  return 'code' in error ? `The command failed (${String(error.code)})` : 'The command failed'
}

if (import.meta.main) {
  try {
    console.log(await main(process.argv.slice(2), process.env))
  } catch (error) {
    console.error(describeFailure(error))
    process.exitCode = 1
  }
}
