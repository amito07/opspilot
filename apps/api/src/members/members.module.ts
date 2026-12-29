import { Module } from '@nestjs/common'
import { InvitesController } from './invites.controller.js'
import { InvitesService } from './invites.service.js'
import { MembersController } from './members.controller.js'
import { MembersService } from './members.service.js'
import { OrganizationController } from './organization.controller.js'
import { PasswordResetsController } from './password-resets.controller.js'
import { PasswordResetsService } from './password-resets.service.js'

@Module({
  controllers: [OrganizationController, MembersController, InvitesController, PasswordResetsController],
  providers: [MembersService, InvitesService, PasswordResetsService],
})
export class MembersModule {}
