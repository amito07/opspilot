import { Client, escapeIdentifier } from 'pg'
import { migrateToLatest } from './migrator.js'
import { ensureRoles, type RolePasswords } from './roles.js'

export interface SetUpOptions {
  adminUrl: string
  database: string
  passwords: RolePasswords
  /** How many days telemetry is kept. Lowering it removes what is older soon after. */
  retentionDays?: number
  /** Drops the database first. Allowed only for test databases. */
  recreate?: boolean
}

const DEFAULT_RETENTION_DAYS = 14

// Any fixed number: it only has to be the same for every setup run.
export const SETUP_LOCK_ID = 7_301_001

const PASSWORD_SETTINGS: Record<keyof RolePasswords, string> = {
  migrator: 'MIGRATOR_DB_PASSWORD',
  api: 'API_DB_PASSWORD',
  worker: 'WORKER_DB_PASSWORD',
}

export function roleUrl(adminUrl: string, database: string, role: string, password: string): string {
  const url = new URL(adminUrl)
  url.username = role
  url.password = password
  url.pathname = database
  return url.toString()
}

/** Creates the database and roles when missing, then migrates. Returns the migrations it applied. */
export async function setUpDatabase(options: SetUpOptions): Promise<string[]> {
  const { adminUrl, database, passwords, retentionDays = DEFAULT_RETENTION_DAYS, recreate = false } = options
  if (recreate && !database.endsWith('_test')) throw new Error('Only a database ending in _test can be recreated')
  for (const key of Object.keys(PASSWORD_SETTINGS) as (keyof RolePasswords)[]) {
    if (!/^[A-Za-z0-9_-]+$/.test(passwords[key])) {
      throw new Error(`${PASSWORD_SETTINGS[key]} may only contain letters, numbers, "-" and "_"`)
    }
  }

  // A record may be a day old when it arrives, so its day must be kept for longer.
  if (!Number.isInteger(retentionDays) || retentionDays < 2 || retentionDays > 90) {
    throw new Error('TELEMETRY_RETENTION_DAYS must be 2-90')
  }

  // Roles belong to the whole server, so every run takes its lock in the same database.
  return withClient(withDatabase(adminUrl, 'postgres'), async (server) => {
    await server.query('select pg_advisory_lock($1)', [SETUP_LOCK_ID])
    const name = escapeIdentifier(database)
    if (recreate) await server.query(`drop database if exists ${name} with (force)`)
    const { rowCount } = await server.query('select 1 from pg_database where datname = $1', [database])
    if (!rowCount) await server.query(`create database ${name}`)

    await withClient(withDatabase(adminUrl, database), (admin) => ensureRoles(admin, database, passwords))
    const migratorUrl = roleUrl(adminUrl, database, 'opspilot_migrator', passwords.migrator)
    const applied = await migrateToLatest(migratorUrl)
    await withClient(migratorUrl, async (migrator) => {
      // A function and not a setting, because any role could change a setting for itself.
      await migrator.query(`create or replace function telemetry.retention_days() returns integer
        language sql stable return ${retentionDays}`)
      await migrator.query('select app.create_telemetry_days()')
    })
    return applied
  })
}

function withDatabase(adminUrl: string, database: string): string {
  const url = new URL(adminUrl)
  url.pathname = database
  return url.toString()
}

async function withClient<Result>(connectionString: string, use: (client: Client) => Promise<Result>): Promise<Result> {
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await use(client)
  } finally {
    await client.end()
  }
}

async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const applied = await setUpDatabase({
    adminUrl: env.ADMIN_DATABASE_URL || 'postgresql://opspilot:opspilot_dev@127.0.0.1:5434/opspilot',
    database: env.DATABASE_NAME || 'opspilot',
    passwords: {
      migrator: env.MIGRATOR_DB_PASSWORD || 'migrator_dev',
      api: env.API_DB_PASSWORD || 'api_dev',
      worker: env.WORKER_DB_PASSWORD || 'worker_dev',
    },
    retentionDays: Number(env.TELEMETRY_RETENTION_DAYS?.trim() || DEFAULT_RETENTION_DAYS),
    recreate: process.argv.includes('--recreate'),
  })
  for (const name of applied) console.log(`Applied ${name}`)
  if (applied.length === 0) console.log('Database is up to date')
}

if (import.meta.main) {
  try {
    await main(process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Database setup failed')
    process.exitCode = 1
  }
}
