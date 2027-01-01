import { Injectable, NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import { type Actor, recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { lockForAdmin } from '../members/members.service.js'
import type { Capability } from './capabilities.js'
import { createKey } from './credential-key.js'

export const MAX_EXPIRY_DAYS = 99_999
const DAY_MS = 24 * 60 * 60 * 1000

/** How long a key may be set to work, for the API and the operator command. */
export function isExpiryDays(days: number): boolean {
  return Number.isInteger(days) && days >= 1 && days <= MAX_EXPIRY_DAYS
}

export function expiryAfter(days: number): Date {
  return new Date(Date.now() + days * DAY_MS)
}

/** Never holds the key or its hash. */
export interface Credential {
  id: string
  keyId: string
  environment: { id: string; name: string }
  capabilities: string[]
  status: 'active' | 'expired' | 'revoked'
  createdAt: Date
  expiresAt: Date | null
  revokedAt: Date | null
  lastUsedAt: Date | null
}

@Injectable()
export class CredentialsService {
  constructor(private readonly tenants: TenantDatabase) {}

  /** The answer is the only place where the key can ever be read. */
  create(
    organizationId: string,
    callerId: string,
    input: { serviceId: string; environmentId: string; capabilities: Capability[]; expiresInDays?: number },
  ): Promise<Credential & { key: string }> {
    const { capabilities, expiresInDays } = input
    return this.tenants.run(organizationId, async (trx) => {
      await lockForAdmin(trx, organizationId, callerId)
      // Also gives the IDs as the database writes them, because the given ones can have capitals.
      const environment = await trx
        .selectFrom('service_environments')
        .select(['id', 'service_id as serviceId'])
        .where('id', '=', input.environmentId)
        .where('service_id', '=', input.serviceId)
        .executeTakeFirst()
      if (!environment) throw new NotFoundException()
      const { id, key } = await insertCredential(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        serviceId: environment.serviceId,
        environmentId: environment.id,
        capabilities,
        expiresAt: expiresInDays === undefined ? undefined : expiryAfter(expiresInDays),
      })
      return { ...(await readCredential(trx, id)), key }
    })
  }

  /** The newest first. */
  list(organizationId: string, serviceId: string): Promise<Credential[]> {
    return this.tenants.run(organizationId, async (trx) => {
      const service = await trx.selectFrom('services').select('id').where('id', '=', serviceId).executeTakeFirst()
      if (!service) throw new NotFoundException()
      return readCredentials(trx, 'c.service_id', service.id)
    })
  }

  /** Revoking again changes nothing, so the first time stays. */
  revoke(organizationId: string, callerId: string, credentialId: string): Promise<Credential> {
    return this.tenants.run(organizationId, async (trx) => {
      await lockForAdmin(trx, organizationId, callerId)
      const revoked = await trx
        .updateTable('integration_credentials')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', credentialId)
        .where('revoked_at', 'is', null)
        .returning(['id', 'service_id as serviceId', 'environment_id as environmentId'])
        .executeTakeFirst()
      if (revoked) {
        const { id, serviceId, environmentId } = revoked
        await recordAudit(trx, {
          organizationId,
          actor: { type: 'user', id: callerId },
          action: 'credential.revoked',
          targetId: id,
          details: { serviceId, environmentId },
        })
      }
      return readCredential(trx, credentialId)
    })
  }
}

/**
 * Makes a new key for an environment and records it. The caller must have checked that the environment belongs to
 * the service. The key cannot be read again, because only its hash is stored.
 */
export async function insertCredential(
  trx: Transaction<Database>,
  input: {
    organizationId: string
    actor: Actor
    serviceId: string
    environmentId: string
    capabilities: Capability[]
    expiresAt?: Date
  },
): Promise<{ id: string; key: string }> {
  const { organizationId, actor, serviceId, environmentId, capabilities, expiresAt } = input
  const { key, keyId, secretHash } = createKey()
  const { id } = await trx
    .insertInto('integration_credentials')
    .values({
      organization_id: organizationId,
      service_id: serviceId,
      environment_id: environmentId,
      key_id: keyId,
      secret_hash: secretHash,
      capabilities,
      expires_at: expiresAt,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await recordAudit(trx, {
    organizationId,
    actor,
    action: 'credential.created',
    targetId: id,
    details: { serviceId, environmentId, capabilities, expiresAt: expiresAt ?? null },
  })
  return { id, key }
}

/** The newest first. Names each column, because the API may not read all of them. */
async function readCredentials(
  trx: Transaction<Database>,
  column: 'c.service_id' | 'c.id',
  value: string,
): Promise<Credential[]> {
  const rows = await trx
    .selectFrom('integration_credentials as c')
    .innerJoin('service_environments as e', 'e.id', 'c.environment_id')
    .leftJoin('ingestion_usage as u', 'u.credential_id', 'c.id')
    .select([
      'c.id',
      'c.key_id as keyId',
      'e.id as environmentId',
      'e.name as environmentName',
      'c.capabilities',
      // By the database's clock, which also decides whether a key still works.
      sql<Credential['status']>`case when c.revoked_at is not null then 'revoked'
        when c.expires_at <= now() then 'expired' else 'active' end`.as('status'),
      'c.created_at as createdAt',
      'c.expires_at as expiresAt',
      'c.revoked_at as revokedAt',
      'u.last_used_at as lastUsedAt',
    ])
    .where(column, '=', value)
    .orderBy('c.created_at', 'desc')
    .orderBy('c.id', 'desc')
    .execute()
  return rows.map(({ id, keyId, environmentId, environmentName, ...rest }) => ({
    id,
    keyId,
    environment: { id: environmentId, name: environmentName },
    ...rest,
  }))
}

async function readCredential(trx: Transaction<Database>, id: string): Promise<Credential> {
  const [credential] = await readCredentials(trx, 'c.id', id)
  if (!credential) throw new NotFoundException()
  return credential
}
