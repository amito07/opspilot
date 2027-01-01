import { Pool } from 'pg'
import { onTestFinished } from 'vitest'
import type { Capability } from '../../src/credentials/capabilities.js'
import { parseKey } from '../../src/credentials/credential-key.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { randomName } from '../isolation/fixtures.js'
import { type Http, queryAsAdmin } from '../test-app.js'
import { testUrls } from '../test-database.js'

export type Kind = 'logs' | 'metrics' | 'deployments'

export interface Sender {
  key: string
  credentialId: string
  organizationId: string
  serviceId: string
  environmentId: string
}

const ALL: Capability[] = ['logs', 'metrics', 'deployments']

/** A credential for `payment-service` unless another is given, in a new organization unless one is given. */
export async function newSender(
  options: { organizationId?: string; service?: string; environment?: string; capabilities?: Capability[]; expiresAt?: Date } = {},
): Promise<Sender> {
  const pool = new Pool({ connectionString: testUrls.migrator })
  onTestFinished(() => pool.end())
  const operator = new TenantDatabase(pool)
  const organizationId = options.organizationId ?? (await createOrganization(operator, randomName()))
  const key = await createCredential(operator, {
    service: 'payment-service',
    environment: 'production',
    capabilities: ALL,
    ...options,
    organizationId,
  })
  const [row] = await queryAsAdmin<Omit<Sender, 'key'>>(
    `select id as "credentialId", organization_id as "organizationId", service_id as "serviceId",
       environment_id as "environmentId" from integration_credentials where key_id = $1`,
    [parseKey(key)!.keyId],
  )
  return { key, ...row! }
}

export function send(http: Http, key: string, kind: Kind, records: unknown[]) {
  return http.post(`/v1/ingestion/${kind}`).set('Authorization', `Bearer ${key}`).send({ records })
}

export function log(changes: Record<string, unknown> = {}) {
  return { timestamp: new Date().toISOString(), severity: 'error', message: randomName(), ...changes }
}

export function metric(changes: Record<string, unknown> = {}) {
  return { timestamp: new Date().toISOString(), name: 'pool.used', type: 'gauge', value: Math.random(), ...changes }
}
