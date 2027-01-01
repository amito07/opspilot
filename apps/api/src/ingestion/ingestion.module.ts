import { type DynamicModule, Module } from '@nestjs/common'
import { IngestionController } from './ingestion.controller.js'
import { IngestionService, RECORDS_PER_MINUTE } from './ingestion.service.js'
import { IntegrationsController } from './integrations.controller.js'
import { TelemetryDays } from './telemetry-days.js'

@Module({})
export class IngestionModule {
  static register(recordsPerMinute: number): DynamicModule {
    return {
      module: IngestionModule,
      controllers: [IngestionController, IntegrationsController],
      providers: [IngestionService, TelemetryDays, { provide: RECORDS_PER_MINUTE, useValue: recordsPerMinute }],
    }
  }
}
