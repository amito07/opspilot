import { Inject, Injectable, NotFoundException } from '@nestjs/common'
import { sql } from 'kysely'
import type { Pool } from 'pg'
import { recordAudit } from '../audit/audit.js'
import { hashPassword, readPassword } from '../auth/password.js'
import { createToken, hashToken } from '../auth/token.js'
import { PG_POOL } from '../database/database.module.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { readBody } from '../http/input.js'
import { INVALID_LINK } from './invites.service.js'

const OPERATOR_REQUIRED = new ApiError(
  409,
  'operator_reset_required',
  'This user also belongs to another organization, so only the operator can reset the password',
)

/** For the operator command, which connects as the owner. Returns the token, which cannot be read again. */
export async function createOperatorReset(pool: Pool, email: string): Promise<string> {
  const { token, hash } = createToken()
  const { rowCount } = await pool.query(
    `insert into identity.password_resets (user_id, token_hash)
     select id, $2 from identity.users where email = identity.normal_email($1)`,
    [email, hash],
  )
  if (!rowCount) throw new Error('No account has that email')
  return token
}

@Injectable()
export class PasswordResetsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly tenants: TenantDatabase,
  ) {}

  /** The token cannot be read again. */
  async issue(organizationId: string, memberId: string, issuedBy: string): Promise<{ token: string; expiresAt: Date }> {
    const { token, hash } = createToken()
    return this.tenants.run(organizationId, async (trx) => {
      const { rows } = await sql<{ result: string; expiresAt: Date }>`
        select result, expires_at as "expiresAt"
        from app.issue_password_reset(${memberId}, ${issuedBy}, ${hash})`.execute(trx)
      const { result, expiresAt } = rows[0]!
      if (result === 'not_found') throw new NotFoundException()
      if (result === 'operator_reset_required') throw OPERATOR_REQUIRED
      if (result !== 'ok') throw new Error('Unknown result of a password reset')

      const members = await sql<{ id: string; email: string }>`
        select id, email from app.list_members() where id = ${memberId}`.execute(trx)
      const member = members.rows[0]
      // Removed since the statement above. The link is rolled back, because it could not work.
      if (!member) throw new NotFoundException()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: issuedBy },
        action: 'password_reset.created',
        targetId: member.id,
        details: { email: member.email },
      })
      return { token, expiresAt }
    })
  }

  /** The link comes before the body, so that one that does not work always gets the same answer. */
  async use(token: string, body: unknown): Promise<void> {
    const tokenHash = hashToken(token)
    if (!tokenHash || !(await this.ask('select app.check_password_reset($1) as usable', [tokenHash]))) {
      throw INVALID_LINK
    }
    // Slow, so only for a link that works. The function below checks the link again.
    const passwordHash = await hashPassword(readPassword(readBody(body, ['password']).password))
    // One statement, so a reset is saved completely or not at all.
    if (!(await this.ask('select app.use_password_reset($1, $2) as usable', [tokenHash, passwordHash]))) {
      throw INVALID_LINK
    }
  }

  private async ask(statement: string, values: unknown[]): Promise<boolean> {
    const { rows } = await this.pool.query<{ usable: boolean }>(statement, values)
    return rows[0]!.usable
  }
}
