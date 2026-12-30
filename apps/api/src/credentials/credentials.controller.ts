import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { invalidField, readBody, readId } from '../http/input.js'
import { CAPABILITIES, type Capability } from './capabilities.js'
import { CredentialsService, isExpiryDays, MAX_EXPIRY_DAYS } from './credentials.service.js'

@Controller('v1')
export class CredentialsController {
  constructor(private readonly credentials: CredentialsService) {}

  @Post('services/:id/credentials')
  @Access('admin')
  create(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const serviceId = readId(id, 'id')
    const fields = readBody(body, ['environmentId', 'capabilities', 'expiresInDays'])
    return this.credentials.create(session.organizationId!, session.userId, {
      serviceId,
      environmentId: readId(fields.environmentId, 'environmentId'),
      capabilities: readCapabilities(fields.capabilities),
      expiresInDays: readExpiresInDays(fields.expiresInDays),
    })
  }

  @Get('services/:id/credentials')
  @Access('admin')
  async list(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return { credentials: await this.credentials.list(session.organizationId!, readId(id, 'id')) }
  }

  @Post('credentials/:id/revoke')
  @HttpCode(200)
  @Access('admin')
  revoke(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.credentials.revoke(session.organizationId!, session.userId, readId(id, 'id'))
  }
}

function readCapabilities(value: unknown): Capability[] {
  // The length comes first, so that the other steps only handle small input.
  if (Array.isArray(value) && value.length >= 1 && value.length <= CAPABILITIES.length) {
    const known = value.filter((name): name is Capability => (CAPABILITIES as readonly unknown[]).includes(name))
    if (new Set(known).size === value.length) return known
  }
  throw invalidField('capabilities', `must be a list of different values from ${CAPABILITIES.join(', ')}`)
}

/** Left out for a key that never expires. */
function readExpiresInDays(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && isExpiryDays(value)) return value
  throw invalidField('expiresInDays', `must be a whole number of days from 1 to ${MAX_EXPIRY_DAYS}`)
}
