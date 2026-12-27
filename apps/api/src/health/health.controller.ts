import { Controller, Get, Inject, Logger, ServiceUnavailableException } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorCode, PG_POOL } from '../database/database.module.js'

@Controller()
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
      await this.pool.query('select 1')
    } catch (error) {
      this.logger.warn(`Database not reachable: ${errorCode(error)}`)
      throw new ServiceUnavailableException({ status: 'not_ready' })
    }
    return { status: 'ready' }
  }
}
