import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import type { Pool } from 'pg'
import type { Database } from './schema.js'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Hides what `work` threw from Kysely. Kysely skips the rollback for an error that says a transaction has
 * already ended, even when that was another transaction, and the connection then goes back to the pool
 * with this one still open.
 */
class WorkFailed extends Error {
  constructor(readonly reason: unknown) {
    super()
  }
}

/** The only way feature code reaches customer data. */
export class TenantDatabase {
  private readonly db: Kysely<Database>

  constructor(pool: Pool) {
    // Shares the pool, which `DatabaseModule` closes. Do not call `destroy` here.
    this.db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  }

  /**
   * Runs `work` in one transaction that can see only the given organization's rows.
   * `work` must await every query it starts, and must not keep `trx` after it returns.
   */
  async run<T>(organizationId: string, work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    if (!UUID.test(organizationId)) throw new Error('A valid organization ID is required')
    try {
      return await this.db.transaction().execute(async (trx) => {
        // `true` limits the setting to this transaction.
        await sql`select set_config('app.org_id', ${organizationId}, true)`.execute(trx)
        try {
          return await work(trx)
        } catch (error) {
          throw new WorkFailed(error)
        }
      })
    } catch (error) {
      throw error instanceof WorkFailed ? error.reason : error
    }
  }
}
