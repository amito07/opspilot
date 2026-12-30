import { Module } from '@nestjs/common'
import { IncidentsController } from './incidents.controller.js'
import { IncidentsService } from './incidents.service.js'
import { InvestigationsController } from './investigations.controller.js'
import { InvestigationsService } from './investigations.service.js'

@Module({
  controllers: [IncidentsController, InvestigationsController],
  providers: [IncidentsService, InvestigationsService],
})
export class IncidentsModule {}
