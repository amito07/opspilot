import { type DynamicModule, Module } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { AccessGuard, WEB_ORIGIN } from './access.guard.js'
import { AuthController } from './auth.controller.js'
import { LoginService } from './login.service.js'
import { SessionStore } from './session.js'

@Module({})
export class AuthModule {
  static register(webOrigin: string): DynamicModule {
    return {
      module: AuthModule,
      global: true,
      controllers: [AuthController],
      providers: [
        { provide: WEB_ORIGIN, useValue: webOrigin },
        // Nest applies it to every route of the app, not only to this module.
        { provide: APP_GUARD, useClass: AccessGuard },
        LoginService,
        SessionStore,
      ],
      exports: [SessionStore],
    }
  }
}
