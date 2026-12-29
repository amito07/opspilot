import { Controller, Get, Inject, Logger, ServiceUnavailableException } from '@nestjs/common'
import type { Pool } from 'pg'
import { Access } from '../auth/access.guard.js'
import { errorCode, PG_POOL } from '../database/database.module.js'

// With the pool's connection timeout, this keeps /ready under its 3-second limit.
// A variable, because the types of `pg` do not list `query_timeout` for a single query.
const READINESS_QUERY = { text: 'select 1', query_timeout: 1000 }

@Controller()
@Access('public')
export class HealthController {
  private readonly logger = new Logger(HealthController.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get('health')
  health() {
    return { status: 'ok' }
  }

  @Get('ready')
  async ready() {
    try {
      await this.pool.query(READINESS_QUERY)
    } catch (error) {
      this.logger.warn(`Database not reachable: ${errorCode(error)}`)
      throw new ServiceUnavailableException({ status: 'not_ready' })
    }
    return { status: 'ready' }
  }
}
