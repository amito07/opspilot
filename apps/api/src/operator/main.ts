import { parseArgs } from 'node:util'
import { Pool } from 'pg'
import { TenantDatabase } from '../database/tenant-database.js'
import { CAPABILITIES, type Capability, createCredential, createOrganization } from './operator.js'

const COMMANDS = {
  'create-organization': ['name'],
  'create-credential': ['organization', 'service', 'environment', 'capabilities', 'expires-in-days'],
}

// The same rule as in 0002_services.sql.
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

const DAY_MS = 24 * 60 * 60 * 1000

/** Runs one command and returns the only thing to print: the new ID or key. */
export async function main(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const run = readCommand(args)
  const connectionString = env.MIGRATOR_DATABASE_URL?.trim()
  if (!connectionString) throw new Error('MIGRATOR_DATABASE_URL is required')

  const pool = new Pool({ connectionString })
  try {
    return await run(new TenantDatabase(pool))
  } finally {
    await pool.end()
  }
}

/** Checks the arguments, so that a mistake is reported before anything connects. */
function readCommand([command, ...rest]: string[]): (tenants: TenantDatabase) => Promise<string> {
  if (command !== 'create-organization' && command !== 'create-credential') {
    throw new Error(`Unknown command. Use ${Object.keys(COMMANDS).join(' or ')}`)
  }
  const { values, positionals } = parseArgs({
    args: rest,
    options: Object.fromEntries(COMMANDS[command].map((name) => [name, { type: 'string' as const }])),
    allowPositionals: true,
  })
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

  const input = {
    organizationId: required('organization'),
    service: readName('service', required('service')),
    environment: readName('environment', required('environment')),
    capabilities: readCapabilities(required('capabilities')),
    expiresAt: values['expires-in-days'] === undefined ? undefined : readExpiry(required('expires-in-days')),
  }
  return (tenants) => createCredential(tenants, input)
}

function readName(option: string, name: string): string {
  if (!NAME.test(name)) {
    throw new Error(
      `--${option} must be 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit`,
    )
  }
  return name
}

function readCapabilities(list: string): Capability[] {
  const names = list.split(',')
  if (!names.every((name): name is Capability => (CAPABILITIES as readonly string[]).includes(name))) {
    throw new Error(`--capabilities must be a comma-separated list of ${CAPABILITIES.join(', ')}`)
  }
  return names
}

function readExpiry(days: string): Date {
  if (!/^[1-9][0-9]{0,4}$/.test(days)) {
    throw new Error('--expires-in-days must be a whole number of days from 1 to 99999')
  }
  return new Date(Date.now() + Number(days) * DAY_MS)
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
