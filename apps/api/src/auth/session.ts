import type { IncomingMessage, ServerResponse } from 'node:http'
import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../database/database.module.js'
import { invalidField } from '../http/input.js'
import { createToken, hashToken } from './token.js'

/** From the lowest to the highest. Each can do everything that the ones before it can. */
export const ROLES = ['viewer', 'engineer', 'admin'] as const
export type Role = (typeof ROLES)[number]

export function readRole(value: unknown): Role {
  const role = ROLES.find((known) => known === value)
  if (!role) throw invalidField('role', `must be one of ${ROLES.join(', ')}`)
  return role
}

/** Who is signed in. The last three are null together, when the user has no active organization. */
export interface Session {
  userId: string
  email: string
  name: string
  organizationId: string | null
  organizationName: string | null
  role: Role | null
}

export interface Membership {
  id: string
  name: string
  role: Role
}

// With this prefix, browsers refuse the cookie unless it is Secure, for / and set by this very host.
const COOKIE = '__Host-opspilot_session'
// No lifetime: the database decides when a session ends.
const COOKIE_SETTINGS = 'Path=/; HttpOnly; Secure; SameSite=Lax'

@Injectable()
export class SessionStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Returns the new session's token, or null if `passwordHash` is no longer the user's. */
  async create(userId: string, passwordHash: string): Promise<string | null> {
    const { token, hash } = createToken()
    const { rows } = await this.pool.query<{ created: boolean }>('select app.create_session($1, $2, $3) as created', [
      userId,
      passwordHash,
      hash,
    ])
    return rows[0]?.created ? token : null
  }

  async find(tokenHash: Buffer): Promise<Session | undefined> {
    const { rows } = await this.pool.query<Session>(
      `select user_id as "userId", email, name, organization_id as "organizationId",
         organization_name as "organizationName", role
       from app.find_session($1)`,
      [tokenHash],
    )
    return rows[0]
  }

  async listOrganizations(tokenHash: Buffer): Promise<Membership[]> {
    const { rows } = await this.pool.query<Membership>('select id, name, role from app.list_organizations($1)', [
      tokenHash,
    ])
    return rows
  }

  /** Returns false if the user is not a member. */
  async switchOrganization(tokenHash: Buffer, organizationId: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ switched: boolean }>('select app.switch_organization($1, $2) as switched', [
      tokenHash,
      organizationId,
    ])
    return rows[0]?.switched ?? false
  }

  async end(tokenHash: Buffer): Promise<void> {
    await this.pool.query('select app.end_session($1)', [tokenHash])
  }
}

export function setSessionCookie(response: ServerResponse, token: string): void {
  response.appendHeader('Set-Cookie', `${COOKIE}=${token}; ${COOKIE_SETTINGS}`)
}

export function clearSessionCookie(response: ServerResponse): void {
  response.appendHeader('Set-Cookie', `${COOKIE}=; ${COOKIE_SETTINGS}; Max-Age=0`)
}

/**
 * Reads the session token and removes the cookies from the request, so that nothing later can log them.
 * Returns the token's hash, or null if there is none or it is malformed.
 */
export function takeSessionHash(request: IncomingMessage): Buffer | null {
  const cookies = (request.headers.cookie ?? '').split(';').map((cookie) => cookie.trim())
  delete request.headers.cookie
  request.rawHeaders = []
  const found = cookies.find((cookie) => cookie.startsWith(`${COOKIE}=`))
  return found ? hashToken(found.slice(COOKIE.length + 1)) : null
}
