import { Injectable, NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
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

  async renameOrganization(organizationId: string, name: string): Promise<void> {
    await this.tenants.run(organizationId, (trx) =>
      trx.updateTable('organizations').set({ name }).where('id', '=', organizationId).execute(),
    )
  }

  list(organizationId: string): Promise<Member[]> {
    return this.tenants.run(organizationId, listMembers)
  }

  async changeRole(organizationId: string, memberId: string, role: Role): Promise<Member> {
    return this.tenants.run(organizationId, async (trx) => {
      const changedId = await lockMember(trx, organizationId, memberId, role)
      await trx.updateTable('organization_members').set({ role }).where('id', '=', changedId).execute()
      return (await listMembers(trx)).find(({ id }) => id === changedId)!
    })
  }

  async remove(organizationId: string, memberId: string): Promise<void> {
    await this.tenants.run(organizationId, async (trx) => {
      await lockMember(trx, organizationId, memberId, null)
      await trx.deleteFrom('organization_members').where('id', '=', memberId).execute()
    })
  }
}

async function listMembers(trx: Transaction<Database>): Promise<Member[]> {
  const { rows } = await sql<Member>`
    select id, email, name, role, created_at as "createdAt" from app.list_members()`.execute(trx)
  return rows
}

/**
 * Makes sure that the member exists and that the change leaves an admin. All such changes in an organization wait
 * for each other, or two admins could remove each other. `newRole` is null for a removal. Returns the member's ID
 * as the database writes it, because the given one can have capitals.
 */
async function lockMember(
  trx: Transaction<Database>,
  organizationId: string,
  memberId: string,
  newRole: Role | null,
): Promise<string> {
  await lockOrganization(trx, organizationId)
  // Read after the lock, in a new statement, so it sees what the change before this one did.
  const members = await trx
    .selectFrom('organization_members')
    .select(['id', 'role'])
    .where('organization_id', '=', organizationId)
    .execute()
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
