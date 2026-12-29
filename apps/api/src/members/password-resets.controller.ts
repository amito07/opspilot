import { Body, Controller, HttpCode, Param, Post, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { readId } from '../http/input.js'
import { PasswordResetsService } from './password-resets.service.js'

@Controller('v1')
export class PasswordResetsController {
  constructor(private readonly resets: PasswordResetsService) {}

  @Post('members/:id/password-reset')
  @Access('admin')
  issue(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.resets.issue(session.organizationId!, readId(id, 'id'), session.userId)
  }

  /** Signs nobody in: the person continues at the login. */
  @Post('password-resets/:token')
  @HttpCode(204)
  @Access('public')
  async use(@Param('token') token: string, @Body() body: unknown) {
    await this.resets.use(token, body)
  }
}
