import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { type Migration, type MigrationProvider, Migrator } from 'kysely/migration'
import { Pool } from 'pg'

// The same relative path from src/database and dist/database.
const MIGRATIONS_DIR = join(import.meta.dirname, '../../migrations')

const sqlFiles: MigrationProvider = {
  async getMigrations() {
    const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith('.sql')).sort()
    const migrations: Record<string, Migration> = {}
    for (const file of files) {
      const statements = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
      migrations[file.slice(0, -'.sql'.length)] = {
        async up(db) {
          await sql.raw(statements).execute(db)
        },
      }
    }
    return migrations
  },
}

/** Applies pending migrations and returns their names. */
export async function migrateToLatest(databaseUrl: string): Promise<string[]> {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
  try {
    const migrator = new Migrator({ db, provider: sqlFiles, migrationTableSchema: 'migrations' })
    const { error, results = [] } = await migrator.migrateToLatest()
    if (error) {
      const failed = results.find((result) => result.status === 'Error')
      const reason = error instanceof Error ? error.message : 'unknown error'
      throw new Error(failed ? `Migration ${failed.migrationName} failed: ${reason}` : `Migrations failed: ${reason}`, {
        cause: error,
      })
    }
    return results.map((result) => result.migrationName)
  } finally {
    await db.destroy()
  }
}
