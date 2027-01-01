import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common'
import { Access } from '../auth/access.guard.js'
import { CredentialGuard, type CredentialRequest, RequiresCapability } from '../credentials/credential.guard.js'
import { readBody } from '../http/input.js'
import { type Connection, IngestionService } from './ingestion.service.js'

@Controller('v1/integrations')
@Access('credential')
@UseGuards(CredentialGuard)
export class IntegrationsController {
  constructor(private readonly ingestion: IngestionService) {}

  /** For a sender to check its key. OpsPilot never stores a key, so nobody else can do that. */
  @Post('test')
  @HttpCode(200)
  @RequiresCapability('any')
  test(@Req() request: CredentialRequest, @Body() body: unknown): Promise<Connection> {
    readBody(body ?? {}, [])
    return this.ingestion.testConnection(request.credential)
  }
}
