import { type DynamicModule, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common'
import { Pool } from 'pg'
import { TenantDatabase } from './tenant-database.js'

export const PG_POOL = Symbol('PG_POOL')

/** A loggable reason. Messages are left out because they can contain connection details. */
export function errorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return error instanceof Error ? error.name : 'unknown'
}

@Module({})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  static register(databaseUrl: string): DynamicModule {
    return {
      module: DatabaseModule,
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
    // Together these keep a readiness check under its 3-second limit.
    connectionTimeoutMillis: 1500,
    query_timeout: 1000,
  })
  // Without a listener, losing an idle connection would crash the process.
  pool.on('error', (error) => logger.warn(`Idle connection lost: ${errorCode(error)}`))
  // The pool stops listening while a connection is in use. The failed query reports the loss.
  pool.on('connect', (client) => client.on('error', () => {}))
  return pool
}
