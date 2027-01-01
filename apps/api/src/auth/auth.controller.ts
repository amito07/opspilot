import type { ServerResponse } from 'node:http'
import { Body, Controller, Get, HttpCode, NotFoundException, Post, Put, Req, Res } from '@nestjs/common'
import { ApiError } from '../http/api-error.js'
import { readBody, readEmail, readId } from '../http/input.js'
import { Access, type PublicRequest, type SessionRequest } from './access.guard.js'
import { withHashingPlace } from './hashing-limit.js'
import { LoginService } from './login.service.js'
import { readPassword } from './password.js'
import { clearSessionCookie, type Membership, type Session, SessionStore, setSessionCookie } from './session.js'

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly logins: LoginService,
    private readonly sessions: SessionStore,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Access('public')
  async login(
    @Req() { sessionHash }: PublicRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const fields = readBody(body, ['email', 'password'])
    const email = readEmail(fields.email)

    // Around the count as well, so that a refusal for lack of a place uses up no attempt. It also checks no password,
    // so it cannot be used to guess more often.
    const token = await withHashingPlace(async () => {
      await this.countAttempt(email)
      return this.logins.logIn(email, fields.password)
    })
    if (!token) throw new ApiError(401, 'invalid_login', 'The email or password is wrong')
    // The browser forgets that session's cookie now, so nobody could end it later.
    if (sessionHash) await this.sessions.end(sessionHash)
    setSessionCookie(response, token)
    return {}
  }

  @Post('logout')
  @HttpCode(204)
  @Access('signed-in')
  async logout(@Req() request: SessionRequest, @Res({ passthrough: true }) response: ServerResponse) {
    await this.sessions.end(request.sessionHash)
    clearSessionCookie(response)
  }

  @Get('me')
  @Access('signed-in')
  async me(@Req() { session, sessionHash }: SessionRequest) {
    const { userId: id, email, name } = session
    return {
      user: { id, email, name },
      activeOrganization: readActive(session),
      organizations: await this.sessions.listOrganizations(sessionHash),
    }
  }

  /** Ends every other session of this person. */
  @Put('password')
  @HttpCode(204)
  @Access('signed-in')
  async changePassword(@Req() { session, sessionHash }: SessionRequest, @Body() body: unknown) {
    const fields = readBody(body, ['currentPassword', 'newPassword'])
    const newPassword = readPassword(fields.newPassword, 'newPassword')
    // Counted like a login, because an open session must not allow more guesses than a login does.
    const currentHash = await withHashingPlace(async () => {
      await this.countAttempt(session.email)
      return this.logins.checkPassword(session.email, fields.currentPassword)
    })
    const isChanged = currentHash !== null && (await this.logins.changePassword(session.userId, currentHash, newPassword, sessionHash))
    if (!isChanged) throw new ApiError(403, 'wrong_password', 'The current password is wrong', { field: 'currentPassword' })
  }

  @Post('active-organization')
  @HttpCode(204)
  @Access('signed-in')
  async switchOrganization(@Req() request: SessionRequest, @Body() body: unknown) {
    const organizationId = readId(readBody(body, ['organizationId']).organizationId, 'organizationId')
    if (!(await this.sessions.switchOrganization(request.sessionHash, organizationId))) throw new NotFoundException()
  }

  private async countAttempt(email: string): Promise<void> {
    const wait = await this.logins.countAttempt(email)
    if (wait === 0) return
    throw new ApiError(429, 'too_many_attempts', 'Too many attempts for this email. Try again later', undefined, wait)
  }
}

function readActive({ organizationId: id, organizationName: name, role }: Session): Membership | null {
  return id !== null && name !== null && role !== null ? { id, name, role } : null
}
