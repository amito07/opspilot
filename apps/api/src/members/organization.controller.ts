import { Body, Controller, Get, Patch, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { readBody, readName } from '../http/input.js'
import { MembersService } from './members.service.js'

// The same limit as in 0001_organizations.sql.
const MAX_NAME_LENGTH = 120

@Controller('v1/organization')
export class OrganizationController {
  constructor(private readonly members: MembersService) {}

  @Get()
  @Access('viewer')
  read(@Req() { session }: SessionRequest) {
    return { id: session.organizationId, name: session.organizationName }
  }

  @Patch()
  @Access('admin')
  async rename(@Req() { session }: SessionRequest, @Body() body: unknown) {
    const name = readName(readBody(body, ['name']).name, 'name', MAX_NAME_LENGTH)
    await this.members.renameOrganization(session.organizationId!, session.userId, name)
    return { id: session.organizationId, name }
  }
}
