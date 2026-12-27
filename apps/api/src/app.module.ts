import { type DynamicModule, Module } from '@nestjs/common'
import type { AppConfig } from './config.js'
import { DatabaseModule } from './database/database.module.js'
import { HealthController } from './health/health.controller.js'

@Module({})
export class AppModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [DatabaseModule.register(config.databaseUrl)],
      controllers: [HealthController],
    }
  }
}
