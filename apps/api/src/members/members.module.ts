import { Module } from '@nestjs/common'
import { InvitesController } from './invites.controller.js'
import { InvitesService } from './invites.service.js'
import { MembersController } from './members.controller.js'
import { MembersService } from './members.service.js'
import { OrganizationController } from './organization.controller.js'

@Module({
  controllers: [OrganizationController, MembersController, InvitesController],
  providers: [MembersService, InvitesService],
})
export class MembersModule {}
