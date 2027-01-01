import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../database/database.module.js'
import { hashPassword, isPassword, UNKNOWN_PASSWORD_HASH, verifyPassword } from './password.js'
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
    const account = await this.findMatch(email, password)
    return account && this.sessions.create(account.userId, account.passwordHash)
  }

  /** Returns the stored hash if this is the account's password, and otherwise null. */
  async checkPassword(email: string, password: unknown): Promise<string | null> {
    return (await this.findMatch(email, password))?.passwordHash ?? null
  }

  /** Returns false, and changes nothing, if `currentHash` is no longer the user's. Only `keptSession` stays. */
  async changePassword(userId: string, currentHash: string, password: string, keptSession: Buffer): Promise<boolean> {
    const { rows } = await this.pool.query<{ changed: boolean }>(
      'select app.change_password($1, $2, $3, $4) as changed',
      [userId, currentHash, await hashPassword(password), keptSession],
    )
    return rows[0]!.changed
  }

  private async findMatch(email: string, password: unknown): Promise<{ userId: string; passwordHash: string } | null> {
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
    return account && isPossible && matches ? account : null
  }
}
