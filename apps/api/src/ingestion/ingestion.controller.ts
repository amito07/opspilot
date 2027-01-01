import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common'
import { Access } from '../auth/access.guard.js'
import { CredentialGuard, type CredentialRequest, RequiresCapability } from '../credentials/credential.guard.js'
import { type IngestionResult, IngestionService } from './ingestion.service.js'

@Controller('v1/ingestion')
@Access('credential')
@UseGuards(CredentialGuard)
export class IngestionController {
  constructor(private readonly ingestion: IngestionService) {}

  @Post('logs')
  @HttpCode(202)
  @RequiresCapability('logs')
  logs(@Req() request: CredentialRequest, @Body() body: unknown): Promise<IngestionResult> {
    return this.ingestion.storeLogs(request.credential, body)
  }

  @Post('metrics')
  @HttpCode(202)
  @RequiresCapability('metrics')
  metrics(@Req() request: CredentialRequest, @Body() body: unknown): Promise<IngestionResult> {
    return this.ingestion.storeMetrics(request.credential, body)
  }

  @Post('deployments')
  @HttpCode(202)
  @RequiresCapability('deployments')
  deployments(@Req() request: CredentialRequest, @Body() body: unknown): Promise<IngestionResult> {
    return this.ingestion.storeDeployments(request.credential, body)
  }
}
