import { type Client, escapeIdentifier, escapeLiteral } from 'pg'

export interface RolePasswords {
  migrator: string
  api: string
  worker: string
}

const ROLE_NAMES: Record<keyof RolePasswords, string> = {
  migrator: 'opspilot_migrator',
  api: 'opspilot_api',
  worker: 'opspilot_worker',
}

/**
 * Creates or updates the three roles and limits who can use the database.
 * `admin` must be connected to `database`, because the grant on its `public` schema applies only there.
 */
export async function ensureRoles(admin: Client, database: string, passwords: RolePasswords): Promise<void> {
  for (const key of Object.keys(ROLE_NAMES) as (keyof RolePasswords)[]) {
    const role = ROLE_NAMES[key]
    const { rowCount } = await admin.query('select 1 from pg_roles where rolname = $1', [role])
    if (!rowCount) await admin.query(`create role ${role}`)
    // Set every time, so a changed password applies and no extra power survives.
    await admin.query(
      `alter role ${role} with login nosuperuser nobypassrls nocreatedb nocreaterole noreplication
       password ${escapeLiteral(passwords[key])}`,
    )
  }

  const name = escapeIdentifier(database)
  await admin.query(`revoke all on database ${name} from public`)
  await admin.query(`grant connect on database ${name} to ${Object.values(ROLE_NAMES).join(', ')}`)
  await admin.query(`grant create on database ${name} to ${ROLE_NAMES.migrator}`)
  await admin.query(`grant create on schema public to ${ROLE_NAMES.migrator}`)
}
