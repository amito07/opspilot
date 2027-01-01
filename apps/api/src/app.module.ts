import { type DynamicModule, Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { AuditModule } from './audit/audit.module.js'
import { AuthModule } from './auth/auth.module.js'
import type { AppConfig } from './config.js'
import { CredentialsModule } from './credentials/credentials.module.js'
import { DatabaseModule } from './database/database.module.js'
import { HealthController } from './health/health.controller.js'
import { ErrorFilter } from './http/error.filter.js'
import { IncidentsModule } from './incidents/incidents.module.js'
import { IngestionModule } from './ingestion/ingestion.module.js'
import { MembersModule } from './members/members.module.js'
import { ServicesModule } from './services/services.module.js'

@Module({})
export class AppModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        DatabaseModule.register(config.databaseUrl),
        AuthModule.register(config.webOrigin),
        MembersModule,
        AuditModule,
        ServicesModule,
        CredentialsModule,
        IncidentsModule,
        IngestionModule.register(config.recordsPerMinute),
      ],
      controllers: [HealthController],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    }
  }
}
