import { setTimeout } from 'node:timers/promises'
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorCode, PG_POOL } from '../database/database.module.js'

const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const MAX_START_DELAY_MS = 2000

/**
 * Keeps the telemetry tables supplied with days to store records in, and removes the expired ones. A batch for a day
 * that does not exist fails, so the API does this itself and depends on no other program for it.
 */
@Injectable()
export class TelemetryDays implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryDays.name)
  private timer?: NodeJS.Timeout
  private running: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Nest waits for this before the API listens, so that the first batch finds its day. But a database that does not
   * answer must not keep the API from starting.
   */
  async onApplicationBootstrap(): Promise<void> {
    await Promise.race([this.updateAndRepeat(), setTimeout(MAX_START_DELAY_MS, undefined, { ref: false })])
  }

  /** Before the pool closes. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    await this.running
  }

  /** Never throws. Returns whether everything was done. */
  async update(): Promise<boolean> {
    try {
      await this.pool.query('select app.create_telemetry_days()')
      await this.pool.query('select app.drop_expired_telemetry()')
      return true
    } catch (error) {
      this.logger.error(`Updating the days of telemetry failed: ${errorCode(error)}`)
      return false
    }
  }

  private async updateAndRepeat(): Promise<void> {
    const update = this.update()
    this.running = update.then(() => {})
    const done = await update
    if (this.stopped) return
    this.timer = globalThis.setTimeout(() => void this.updateAndRepeat(), done ? HOUR_MS : MINUTE_MS)
    this.timer.unref()
  }
}
