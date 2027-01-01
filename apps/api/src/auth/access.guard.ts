import type { IncomingMessage } from 'node:http'
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { ApiError } from '../http/api-error.js'
import { type Role, ROLES, type Session, SessionStore, takeSessionHash } from './session.js'

/**
 * Who may use a route. A role includes the higher ones. `credential` is for routes with `CredentialGuard`,
 * which does the check there. Without a declaration, every request is refused.
 */
export const Access = Reflector.createDecorator<'public' | 'credential' | 'signed-in' | Role>()

/** On every route, the hash of the session token that was sent. On a public one, nobody has looked it up. */
export type PublicRequest = IncomingMessage & { sessionHash: Buffer | null }

/** A request on a route for people who are signed in. */
export type SessionRequest = IncomingMessage & { sessionHash: Buffer; session: Session }

export const WEB_ORIGIN = Symbol('WEB_ORIGIN')

/** Runs before every route. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(WEB_ORIGIN) private readonly webOrigin: string,
    private readonly sessions: SessionStore,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<PublicRequest & { session?: Session }>()
    request.sessionHash = takeSessionHash(request)

    const access = this.reflector.getAllAndOverride(Access, [context.getHandler(), context.getClass()])
    if (!access) throw forbidden()
    // Browsers do not send credentials by themselves, so another site cannot misuse them.
    if (access === 'credential') return true

    const isRead = request.method === 'GET' || request.method === 'HEAD'
    if (!isRead && request.headers.origin !== this.webOrigin) {
      throw new ApiError(403, 'origin_not_allowed', 'Changes are accepted only from the OpsPilot web app')
    }
    if (access === 'public') return true

    const session = request.sessionHash && (await this.sessions.find(request.sessionHash))
    if (!session) throw new ApiError(401, 'not_signed_in', 'Sign in first')
    if (access !== 'signed-in') {
      checkOrganization(session, request.headers['x-organization-id'])
      checkRole(session, access)
    }
    request.session = session
    return true
  }
}

/**
 * All tabs of a browser share one active organization. A page names the one it shows, so that what it sends cannot
 * end up in another, after a switch that it does not know of yet. Without the header, nothing is checked.
 */
function checkOrganization({ organizationId }: Session, shown: string | string[] | undefined): void {
  if (shown !== undefined && shown !== organizationId) {
    throw new ApiError(409, 'organization_changed', 'This page belongs to another organization than the active one')
  }
}

function checkRole({ role }: Session, needed: Role): void {
  if (!role) throw new ApiError(403, 'no_active_organization', 'You have no active organization')
  if (ROLES.indexOf(role) < ROLES.indexOf(needed)) throw forbidden()
}

export function forbidden(): ApiError {
  return new ApiError(403, 'forbidden', 'You are not allowed to do this')
}
