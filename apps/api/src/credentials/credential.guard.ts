import type { IncomingMessage } from 'node:http'
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import type { Pool } from 'pg'
import { PG_POOL } from '../database/database.module.js'
import { ApiError } from '../http/api-error.js'
import type { Capability } from './capabilities.js'
import { parseKey } from './credential-key.js'

/** What a verified credential gives access to. */
export interface CredentialScope {
  credentialId: string
  organizationId: string
  serviceId: string
  environmentId: string
  capabilities: string[]
}

export type CredentialRequest = IncomingMessage & { credential: CredentialScope }

/** The capability a route needs, or `any`. Without a declaration, the guard refuses every request. */
export const RequiresCapability = Reflector.createDecorator<Capability | 'any'>()

@Injectable()
export class CredentialGuard implements CanActivate {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<CredentialRequest>()
    const scope = await this.findScope(takeKey(request))
    // The same answer for every cause, so that it reveals nothing about the key.
    if (!scope) throw new ApiError(401, 'invalid_credential', 'A valid ingestion credential is required')
    const needed = this.reflector.get(RequiresCapability, context.getHandler())
    if (needed !== 'any' && !scope.capabilities.includes(needed)) {
      throw new ApiError(403, 'missing_capability', 'The credential does not allow this kind of data')
    }
    request.credential = scope
    return true
  }

  private async findScope(key: string): Promise<CredentialScope | undefined> {
    const parsed = parseKey(key)
    if (!parsed) return undefined
    const { rows } = await this.pool.query<CredentialScope>(
      `select credential_id as "credentialId", organization_id as "organizationId", service_id as "serviceId",
         environment_id as "environmentId", capabilities
       from app.find_credential($1, $2)`,
      [parsed.keyId, parsed.secretHash],
    )
    return rows[0]
  }
}

/** Reads the key and removes it from the request, so that nothing later can log it. */
function takeKey(request: IncomingMessage): string {
  const [, key = ''] = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? '') ?? []
  delete request.headers.authorization
  request.rawHeaders = []
  return key
}
