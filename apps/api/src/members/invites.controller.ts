import type { ServerResponse } from 'node:http'
import { Body, Controller, HttpCode, Param, Post, Req, Res } from '@nestjs/common'
import { Access, type PublicRequest, type SessionRequest } from '../auth/access.guard.js'
import { readRole, SessionStore, setSessionCookie } from '../auth/session.js'
import { readBody, readEmail } from '../http/input.js'
import { InvitesService } from './invites.service.js'

@Controller('v1/invites')
export class InvitesController {
  constructor(
    private readonly invites: InvitesService,
    private readonly sessions: SessionStore,
  ) {}

  @Post()
  @Access('admin')
  create(@Req() { session }: SessionRequest, @Body() body: unknown) {
    const fields = readBody(body, ['email', 'role'])
    return this.invites.create({
      organizationId: session.organizationId!,
      email: readEmail(fields.email),
      role: readRole(fields.role),
      createdBy: session.userId,
    })
  }

  @Post(':token/accept')
  @HttpCode(200)
  @Access('public')
  async accept(
    @Req() { sessionHash }: PublicRequest,
    @Param('token') token: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const newSession = await this.invites.accept(token, readBody(body, ['name', 'password']), sessionHash)
    if (newSession) {
      // First, because the invite is used up now.
      setSessionCookie(response, newSession)
      if (sessionHash) await this.sessions.end(sessionHash)
    }
    return {}
  }
}
