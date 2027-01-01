import { randomUUID } from 'node:crypto'
import { OPERATOR, recordAudit } from '../audit/audit.js'
import type { Capability } from '../credentials/capabilities.js'
import { insertCredential } from '../credentials/credentials.service.js'
import type { TenantDatabase } from '../database/tenant-database.js'
import { lockOrganization } from '../members/members.service.js'
import { readDependencies, replaceDependencies } from '../services/dependencies.js'

/** Returns the new organization's ID. */
export async function createOrganization(tenants: TenantDatabase, name: string): Promise<string> {
  // Chosen here, because row-level security needs it before the row exists.
  const id = randomUUID()
  await tenants.run(id, async (trx) => {
    await trx.insertInto('organizations').values({ id, name }).execute()
    await recordAudit(trx, { organizationId: id, actor: OPERATOR, action: 'organization.created', targetId: id })
  })
  return id
}

/** Adds one service to those that another one calls, and keeps the others. */
export async function addDependency(
  tenants: TenantDatabase,
  { organizationId, service, dependsOn }: { organizationId: string; service: string; dependsOn: string },
): Promise<void> {
  if (service === dependsOn) throw new Error('A service cannot depend on itself')
  await tenants.run(organizationId, async (trx) => {
    await lockOrganization(trx, organizationId)
    const found = await trx.selectFrom('services').select(['id', 'name']).where('name', 'in', [service, dependsOn]).execute()
    const caller = found.find(({ name }) => name === service)
    const called = found.find(({ name }) => name === dependsOn)
    if (!caller || !called) throw new Error('The organization does not have both services')
    const current = (await readDependencies(trx)).dependsOn.get(caller.id) ?? []
    const ids = new Set([...current.map(({ id }) => id), called.id])
    await replaceDependencies(trx, { organizationId, actor: OPERATOR, serviceId: caller.id, dependsOn: [...ids] })
  })
}

/** Creates the service and environment if needed. Returns the key, which cannot be read again. */
export async function createCredential(
  tenants: TenantDatabase,
  input: {
    organizationId: string
    service: string
    environment: string
    capabilities: Capability[]
    expiresAt?: Date
  },
): Promise<string> {
  const { organizationId, service, environment, capabilities, expiresAt } = input
  return tenants.run(organizationId, async (trx) => {
    const organization = await trx
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', organizationId)
      .executeTakeFirst()
    if (!organization) throw new Error('No organization has that ID')

    // Nothing is returned for one that exists already.
    const newService = await trx
      .insertInto('services')
      .values({ organization_id: organizationId, name: service })
      .onConflict((conflict) => conflict.columns(['organization_id', 'name']).doNothing())
      .returning('id')
      .executeTakeFirst()
    const { id: serviceId } = await trx
      .selectFrom('services')
      .select('id')
      .where('name', '=', service)
      .executeTakeFirstOrThrow()

    const newEnvironment = await trx
      .insertInto('service_environments')
      .values({ organization_id: organizationId, service_id: serviceId, name: environment })
      .onConflict((conflict) => conflict.columns(['organization_id', 'service_id', 'name']).doNothing())
      .returning('id')
      .executeTakeFirst()
    const { id: environmentId } = await trx
      .selectFrom('service_environments')
      .select('id')
      .where('service_id', '=', serviceId)
      .where('name', '=', environment)
      .executeTakeFirstOrThrow()

    if (newService) {
      await recordAudit(trx, {
        organizationId,
        actor: OPERATOR,
        action: 'service.created',
        targetId: serviceId,
        details: { name: service, environments: [environment] },
      })
    } else if (newEnvironment) {
      await recordAudit(trx, {
        organizationId,
        actor: OPERATOR,
        action: 'environment.created',
        targetId: environmentId,
        details: { serviceId, name: environment },
      })
    }

    const { key } = await insertCredential(trx, {
      organizationId,
      actor: OPERATOR,
      serviceId,
      environmentId,
      capabilities,
      expiresAt,
    })
    return key
  })
}
