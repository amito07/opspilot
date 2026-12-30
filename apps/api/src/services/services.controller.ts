import { Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { invalidField, readBody, readId, readSlug } from '../http/input.js'
import { ServicesService } from './services.service.js'

const MAX_ENVIRONMENTS = 20

@Controller('v1/services')
export class ServicesController {
  constructor(private readonly services: ServicesService) {}

  @Get()
  @Access('viewer')
  async list(@Req() { session }: SessionRequest) {
    return { services: await this.services.list(session.organizationId!) }
  }

  @Get(':id')
  @Access('viewer')
  find(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.services.find(session.organizationId!, readId(id, 'id'))
  }

  @Post()
  @Access('admin')
  create(@Req() { session }: SessionRequest, @Body() body: unknown) {
    const fields = readBody(body, ['name', 'environments'])
    const name = readSlug(fields.name, 'name')
    const environments = readEnvironments(fields.environments)
    return this.services.create(session.organizationId!, session.userId, name, environments)
  }

  @Patch(':id')
  @Access('admin')
  rename(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const serviceId = readId(id, 'id')
    const name = readSlug(readBody(body, ['name']).name, 'name')
    return this.services.rename(session.organizationId!, session.userId, serviceId, name)
  }

  @Post(':id/environments')
  @Access('admin')
  addEnvironment(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const serviceId = readId(id, 'id')
    const name = readSlug(readBody(body, ['name']).name, 'name')
    return this.services.addEnvironment(session.organizationId!, session.userId, serviceId, name)
  }
}

function readEnvironments(value: unknown): string[] {
  // The length comes first, so that the other steps only handle small input.
  if (Array.isArray(value) && value.length >= 1 && value.length <= MAX_ENVIRONMENTS) {
    const names = value.map((name) => readSlug(name, 'environments'))
    if (new Set(names).size === names.length) return names
  }
  throw invalidField('environments', `must be a list of 1 to ${MAX_ENVIRONMENTS} different names`)
}
