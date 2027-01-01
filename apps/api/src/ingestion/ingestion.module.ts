import { Module } from '@nestjs/common'
import { IngestionController } from './ingestion.controller.js'
import { IngestionService } from './ingestion.service.js'
import { TelemetryDays } from './telemetry-days.js'

@Module({ controllers: [IngestionController], providers: [IngestionService, TelemetryDays] })
export class IngestionModule {}
