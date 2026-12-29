import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { readRole } from '../auth/session.js'
import { readBody, readId } from '../http/input.js'
import { MembersService } from './members.service.js'

@Controller('v1/members')
@Access('admin')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  async list(@Req() { session }: SessionRequest) {
    return { members: await this.members.list(session.organizationId!) }
  }

  @Patch(':id')
  changeRole(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const memberId = readId(id, 'id')
    const role = readRole(readBody(body, ['role']).role)
    return this.members.changeRole(session.organizationId!, session.userId, memberId, role)
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Req() { session }: SessionRequest, @Param('id') id: string) {
    await this.members.remove(session.organizationId!, session.userId, readId(id, 'id'))
  }
}
