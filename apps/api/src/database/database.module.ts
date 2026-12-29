import { type DynamicModule, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common'
import { Pool } from 'pg'
import { TenantDatabase } from './tenant-database.js'

export const PG_POOL = Symbol('PG_POOL')

// The errors that `pg` and `pg-pool` create without a code, by their exact messages.
const TIMEOUT_CODES = new Map([
  ['timeout expired', 'CONNECTION_TIMEOUT'],
  ['timeout exceeded when trying to connect', 'CONNECTION_TIMEOUT'],
  ['Connection terminated due to connection timeout', 'CONNECTION_TIMEOUT'],
  ['Query read timeout', 'QUERY_TIMEOUT'],
])

/** A loggable reason. Messages are left out because they can contain connection details. */
export function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  if ('code' in error && typeof error.code === 'string') return error.code
  return TIMEOUT_CODES.get(error.message) ?? error.name
}

@Module({})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  static register(databaseUrl: string): DynamicModule {
    return {
      module: DatabaseModule,
      global: true,
      providers: [
        { provide: PG_POOL, useFactory: () => createPool(databaseUrl) },
        { provide: TenantDatabase, useFactory: (pool: Pool) => new TenantDatabase(pool), inject: [PG_POOL] },
      ],
      exports: [PG_POOL, TenantDatabase],
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end()
  }
}

function createPool(connectionString: string): Pool {
  const logger = new Logger('Database')
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 1500,
    // Postgres stops the work itself. The longer limit on this side is for when it does not answer at all.
    statement_timeout: 5000,
    query_timeout: 6000,
  })
  // Without a listener, losing an idle connection would crash the process.
  pool.on('error', (error) => logger.warn(`Idle connection lost: ${errorCode(error)}`))
  // The pool stops listening while a connection is in use. The failed query reports the loss.
  pool.on('connect', (client) => client.on('error', () => {}))
  return pool
}
