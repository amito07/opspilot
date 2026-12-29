import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../database/database.module.js'
import { isPassword, UNKNOWN_PASSWORD_HASH, verifyPassword } from './password.js'
import { SessionStore } from './session.js'

@Injectable()
export class LoginService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly sessions: SessionStore,
  ) {}

  /**
   * Returns the seconds to wait, or 0 if this attempt is allowed. Call it before `logIn`, and never in a
   * transaction: a rollback would undo the count.
   */
  async countAttempt(email: string): Promise<number> {
    const { rows } = await this.pool.query<{ wait: number }>('select app.count_login_attempt($1) as wait', [email])
    return rows[0]!.wait
  }

  /** Returns a session token, or null. The reason for a null must stay unknown, also by the time it takes. */
  async logIn(email: string, password: unknown): Promise<string | null> {
    const { rows } = await this.pool.query<{ userId: string; passwordHash: string }>(
      'select user_id as "userId", password_hash as "passwordHash" from app.find_login($1)',
      [email],
    )
    const account = rows[0]
    const isPossible = isPassword(password)
    const matches = await verifyPassword(
      isPossible ? password : '',
      account?.passwordHash ?? UNKNOWN_PASSWORD_HASH,
    )
    if (!account || !isPossible || !matches) return null
    return this.sessions.create(account.userId, account.passwordHash)
  }
}
