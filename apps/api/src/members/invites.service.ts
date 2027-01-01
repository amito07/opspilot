import { Inject, Injectable, NotFoundException } from '@nestjs/common'
import { sql } from 'kysely'
import type { Pool } from 'pg'
import { OPERATOR, recordAudit } from '../audit/audit.js'
import { hashPassword, readPassword } from '../auth/password.js'
import type { Role } from '../auth/session.js'
import { createToken, hashToken } from '../auth/token.js'
import { PG_POOL } from '../database/database.module.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { readName } from '../http/input.js'
import { lockForAdmin, lockOrganization } from './members.service.js'

// The same limit as in 0006_accounts.sql.
const MAX_NAME_LENGTH = 80

const ALREADY_MEMBER = new ApiError(409, 'already_member', 'That email already belongs to a member')
/** The one answer for every link that does not work, whatever the reason. */
export const INVALID_LINK = new ApiError(404, 'invalid_link', 'This link is not valid, or no longer works')

/** What the functions in 0007_invites.sql return instead of 'ok'. */
const REFUSALS = new Map([
  ['invalid_link', INVALID_LINK],
  ['sign_in_required', new ApiError(409, 'sign_in_required', 'This email has an account. Sign in to it first')],
  ['wrong_account', new ApiError(403, 'wrong_account', 'This invite is for another account')],
  ['already_member', ALREADY_MEMBER],
])

/** One that was neither accepted nor replaced. */
export interface Invite {
  id: string
  email: string
  role: Role
  status: 'open' | 'expired'
  createdAt: Date
  expiresAt: Date
}

export interface NewInvite {
  organizationId: string
  email: string
  role: Role
  /** The admin's user ID, or null for the operator. */
  createdBy: string | null
}

/** Replaces the open invite for that email, if there is one. The token cannot be read again. */
export async function createInvite(
  tenants: TenantDatabase,
  { organizationId, email, role, createdBy }: NewInvite,
): Promise<{ id: string; token: string; expiresAt: Date }> {
  const { token, hash } = createToken()
  const normalEmail = sql<string>`app.normal_email(${email})`

  const { id, expires_at } = await tenants.run(organizationId, async (trx) => {
    // Two invites for one email must wait for each other.
    if (!(await lockOrganization(trx, organizationId))) throw new Error('No organization has that ID')

    await trx
      .updateTable('invites')
      .set({ replaced_at: sql`now()` })
      // The operator sees every organization's invites.
      .where('organization_id', '=', organizationId)
      .where('email', '=', normalEmail)
      .where('accepted_at', 'is', null)
      .where('replaced_at', 'is', null)
      .execute()
    // After the update, which waits for an acceptance that is under way.
    const members = await sql`select from app.list_members() where email = ${normalEmail}`.execute(trx)
    if (members.rows.length > 0) throw ALREADY_MEMBER

    const invite = await trx
      .insertInto('invites')
      .values({ organization_id: organizationId, email: normalEmail, role, token_hash: hash, created_by: createdBy })
      .returning(['id', 'email', 'expires_at'])
      .executeTakeFirstOrThrow()
    await recordAudit(trx, {
      organizationId,
      actor: createdBy === null ? OPERATOR : { type: 'user', id: createdBy },
      action: 'invite.created',
      targetId: invite.id,
      details: { role, email: invite.email },
    })
    return invite
  })
  return { id, token, expiresAt: expires_at }
}

@Injectable()
export class InvitesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly tenants: TenantDatabase,
  ) {}

  create(invite: NewInvite) {
    return createInvite(this.tenants, invite)
  }

  /** The newest first. */
  list(organizationId: string): Promise<Invite[]> {
    return this.tenants.run(organizationId, async (trx) => {
      const rows = await trx
        .selectFrom('invites')
        .select(['id', 'email', 'role', 'created_at as createdAt', 'expires_at as expiresAt'])
        // By the database's clock, which also decides whether a link still works.
        .select(sql<Invite['status']>`case when expires_at > now() then 'open' else 'expired' end`.as('status'))
        .where('accepted_at', 'is', null)
        .where('replaced_at', 'is', null)
        .orderBy('id', 'desc')
        .execute()
      // The table allows no other role.
      return rows.map((row) => ({ ...row, role: row.role as Role }))
    })
  }

  /** Cancelling again changes nothing. */
  async cancel(organizationId: string, callerId: string, inviteId: string): Promise<void> {
    await this.tenants.run(organizationId, async (trx) => {
      await lockForAdmin(trx, organizationId, callerId)
      const cancelled = await trx
        .updateTable('invites')
        .set({ replaced_at: sql`now()` })
        .where('id', '=', inviteId)
        .where('accepted_at', 'is', null)
        .where('replaced_at', 'is', null)
        .returning(['id', 'role', 'email'])
        .executeTakeFirst()
      if (cancelled) {
        const { id, role, email } = cancelled
        const actor = { type: 'user', id: callerId } as const
        await recordAudit(trx, { organizationId, actor, action: 'invite.cancelled', targetId: id, details: { role, email } })
        return
      }
      const earlier = await trx
        .selectFrom('invites')
        .select('id')
        .where('id', '=', inviteId)
        .where('replaced_at', 'is not', null)
        .executeTakeFirst()
      if (!earlier) throw new NotFoundException()
    })
  }

  /**
   * Returns the token of a new session if this created an account. Otherwise the current session now has the joined
   * organization as its active one, and the result is null.
   */
  async accept(
    token: string,
    fields: { name?: unknown; password?: unknown },
    sessionHash: Buffer | null,
  ): Promise<string | null> {
    const inviteHash = hashToken(token)
    const invite = inviteHash && (await this.find(inviteHash))
    if (!invite) throw INVALID_LINK

    if (invite.hasAccount) {
      await this.finish('select app.accept_invite_as_user($1, $2) as result', [inviteHash, sessionHash])
      return null
    }
    const name = readName(fields.name, 'name', MAX_NAME_LENGTH)
    // Slow, so only for a link that works. The function below checks the link again.
    const passwordHash = await hashPassword(readPassword(fields.password))
    const session = createToken()
    await this.finish('select app.accept_invite_as_new_user($1, $2, $3, $4) as result', [
      inviteHash,
      name,
      passwordHash,
      session.hash,
    ])
    return session.token
  }

  private async find(tokenHash: Buffer): Promise<{ hasAccount: boolean } | undefined> {
    const { rows } = await this.pool.query<{ hasAccount: boolean }>(
      'select has_account as "hasAccount" from app.find_invite($1)',
      [tokenHash],
    )
    return rows[0]
  }

  /** One statement, so an acceptance is saved completely or not at all. */
  private async finish(statement: string, values: unknown[]): Promise<void> {
    const { rows } = await this.pool.query<{ result: string }>(statement, values)
    const { result } = rows[0]!
    if (result !== 'ok') throw REFUSALS.get(result) ?? new Error('Unknown result of an acceptance')
  }
}
