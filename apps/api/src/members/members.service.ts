import { Injectable, NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import { recordAudit } from '../audit/audit.js'
import { forbidden } from '../auth/access.guard.js'
import type { Role } from '../auth/session.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'

export interface Member {
  id: string
  email: string
  name: string
  role: Role
  createdAt: Date
}

@Injectable()
export class MembersService {
  constructor(private readonly tenants: TenantDatabase) {}

  async renameOrganization(organizationId: string, callerId: string, name: string): Promise<void> {
    await this.tenants.run(organizationId, async (trx) => {
      await lockForAdmin(trx, organizationId, callerId)
      const { numUpdatedRows } = await trx
        .updateTable('organizations')
        .set({ name })
        .where('id', '=', organizationId)
        .where('name', '<>', name)
        .executeTakeFirstOrThrow()
      if (numUpdatedRows === 0n) return
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'organization.renamed',
        targetId: organizationId,
      })
    })
  }

  list(organizationId: string): Promise<Member[]> {
    return this.tenants.run(organizationId, listMembers)
  }

  async changeRole(organizationId: string, callerId: string, memberId: string, role: Role): Promise<Member> {
    return this.tenants.run(organizationId, async (trx) => {
      const id = findMember(await lockForAdmin(trx, organizationId, callerId), memberId, role)
      const member = await readMember(trx, id)
      if (member.role === role) return member
      await trx.updateTable('organization_members').set({ role }).where('id', '=', id).execute()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'member.role_changed',
        targetId: id,
        details: { from: member.role, to: role, email: member.email },
      })
      return { ...member, role }
    })
  }

  async remove(organizationId: string, callerId: string, memberId: string): Promise<void> {
    await this.tenants.run(organizationId, async (trx) => {
      const id = findMember(await lockForAdmin(trx, organizationId, callerId), memberId, null)
      const { role, email } = await readMember(trx, id)
      await trx.deleteFrom('organization_members').where('id', '=', id).execute()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'member.removed',
        targetId: id,
        details: { role, email },
      })
    })
  }
}

async function listMembers(trx: Transaction<Database>): Promise<Member[]> {
  const { rows } = await sql<Member>`
    select id, email, name, role, created_at as "createdAt" from app.list_members()`.execute(trx)
  return rows
}

/** A member that `findMember` found. */
async function readMember(trx: Transaction<Database>, memberId: string): Promise<Member> {
  return (await listMembers(trx)).find(({ id }) => id === memberId)!
}

interface CurrentMember {
  id: string
  userId: string
  role: string
}

/**
 * Makes all changes by admins in an organization wait for each other, then returns its members. The caller must still
 * be an admin: the guard checked that before the wait, and the change before this one may have ended it.
 */
export async function lockForAdmin(
  trx: Transaction<Database>,
  organizationId: string,
  callerId: string,
): Promise<CurrentMember[]> {
  await lockOrganization(trx, organizationId)
  // Read after the lock, in a new statement, so it sees what the change before this one did.
  const members = await trx
    .selectFrom('organization_members')
    .select(['id', 'user_id as userId', 'role'])
    .where('organization_id', '=', organizationId)
    .execute()
  if (!members.some(({ userId, role }) => userId === callerId && role === 'admin')) throw forbidden()
  return members
}

/**
 * Makes sure that the member exists and that the change leaves an admin. `newRole` is null for a removal. Returns the
 * member's ID as the database writes it, because the given one can have capitals.
 */
function findMember(members: CurrentMember[], memberId: string, newRole: Role | null): string {
  const member = members.find(({ id }) => id === memberId.toLowerCase())
  if (!member) throw new NotFoundException()
  const isOnlyAdmin = member.role === 'admin' && !members.some(({ id, role }) => role === 'admin' && id !== member.id)
  if (isOnlyAdmin && newRole !== 'admin') {
    throw new ApiError(409, 'last_admin', 'An organization needs at least one admin')
  }
  return member.id
}

/** Returns false if the organization does not exist. New rows that only point to it do not wait for this lock. */
export async function lockOrganization(trx: Transaction<Database>, organizationId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('organizations')
    .select('id')
    .where('id', '=', organizationId)
    .forNoKeyUpdate()
    .executeTakeFirst()
  return row !== undefined
}
