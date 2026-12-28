import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import type { Pool } from 'pg'
import type { Database } from './schema.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The only way feature code reaches customer data. */
export class TenantDatabase {
  private readonly db: Kysely<Database>

  constructor(pool: Pool) {
    // Shares the pool, which `DatabaseModule` closes. Do not call `destroy` here.
    this.db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  }

  /** Runs `work` in one transaction that can see only the given organization's rows. */
  async run<T>(organizationId: string, work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    if (!UUID.test(organizationId)) throw new Error('A valid organization ID is required')
    return this.db.transaction().execute(async (trx) => {
      // `true` limits the setting to this transaction.
      await sql`select set_config('app.org_id', ${organizationId}, true)`.execute(trx)
      return work(trx)
    })
  }
}
