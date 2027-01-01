import { Injectable, NotFoundException } from '@nestjs/common'
import { sql, type Transaction } from 'kysely'
import { recordAudit } from '../audit/audit.js'
import { errorCode } from '../database/database.module.js'
import type { Database } from '../database/schema.js'
import { TenantDatabase } from '../database/tenant-database.js'
import { ApiError } from '../http/api-error.js'
import { lockForAdmin } from '../members/members.service.js'
import { type NamedService, readDependencies, replaceDependencies } from './dependencies.js'
import { type EnvironmentHealth, readHealth } from './health.js'

export interface Environment {
  id: string
  name: string
}

export interface Service {
  id: string
  name: string
  createdAt: Date
  /** What it may send in addition to the fixed list of attributes. */
  attributes: string[]
  environments: Environment[]
  /** The services that it calls, and those that call it. */
  dependsOn: NamedService[]
  usedBy: NamedService[]
}

@Injectable()
export class ServicesService {
  constructor(private readonly tenants: TenantDatabase) {}

  list(organizationId: string): Promise<Service[]> {
    return this.tenants.run(organizationId, (trx) => readServices(trx))
  }

  find(organizationId: string, serviceId: string): Promise<Service> {
    return this.tenants.run(organizationId, (trx) => readService(trx, serviceId))
  }

  health(organizationId: string, serviceId: string): Promise<{ environments: EnvironmentHealth[] }> {
    return this.tenants.run(organizationId, (trx) => readHealth(trx, serviceId))
  }

  create(organizationId: string, callerId: string, name: string, environments: string[]): Promise<Service> {
    return this.change(organizationId, callerId, async (trx) => {
      const { id } = await trx
        .insertInto('services')
        .values({ organization_id: organizationId, name })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('service_environments')
        .values(environments.map((environment) => ({ organization_id: organizationId, service_id: id, name: environment })))
        .execute()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'service.created',
        targetId: id,
        details: { name, environments },
      })
      return readService(trx, id)
    })
  }

  rename(organizationId: string, callerId: string, serviceId: string, name: string): Promise<Service> {
    return this.change(organizationId, callerId, async (trx) => {
      const service = await readService(trx, serviceId)
      if (service.name === name) return service
      await trx.updateTable('services').set({ name, updated_at: sql<Date>`now()` }).where('id', '=', service.id).execute()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'service.renamed',
        targetId: service.id,
        details: { from: service.name, to: name },
      })
      return { ...service, name }
    })
  }

  /** Replaces the whole list. The next batch of the service uses it. */
  setAttributes(organizationId: string, callerId: string, serviceId: string, names: string[]): Promise<Service> {
    return this.change(organizationId, callerId, async (trx) => {
      const service = await readService(trx, serviceId)
      const attributes = names.toSorted()
      const added = attributes.filter((name) => !service.attributes.includes(name))
      const removed = service.attributes.filter((name) => !attributes.includes(name))
      if (added.length === 0 && removed.length === 0) return service
      await trx
        .updateTable('services')
        .set({ attributes, updated_at: sql<Date>`now()` })
        .where('id', '=', service.id)
        .execute()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'service.attributes_changed',
        targetId: service.id,
        details: { added, removed },
      })
      return { ...service, attributes }
    })
  }

  /** Replaces the whole list. The next investigation uses it. */
  setDependencies(organizationId: string, callerId: string, serviceId: string, dependsOn: string[]): Promise<Service> {
    return this.change(organizationId, callerId, async (trx) => {
      // The ID as the database writes it, because the given one can have capitals.
      const { id } = await readService(trx, serviceId)
      await replaceDependencies(trx, { organizationId, actor: { type: 'user', id: callerId }, serviceId: id, dependsOn })
      return readService(trx, id)
    })
  }

  addEnvironment(organizationId: string, callerId: string, serviceId: string, name: string): Promise<Environment> {
    return this.change(organizationId, callerId, async (trx) => {
      // The ID as the database writes it, because the given one can have capitals.
      const { id } = await readService(trx, serviceId)
      const environment = await trx
        .insertInto('service_environments')
        .values({ organization_id: organizationId, service_id: id, name })
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow()
      await recordAudit(trx, {
        organizationId,
        actor: { type: 'user', id: callerId },
        action: 'environment.created',
        targetId: environment.id,
        details: { serviceId: id, name },
      })
      return environment
    })
  }

  /** Runs a change by an admin. The only unique values that such a change writes are names. */
  private async change<T>(
    organizationId: string,
    callerId: string,
    work: (trx: Transaction<Database>) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.tenants.run(organizationId, async (trx) => {
        await lockForAdmin(trx, organizationId, callerId)
        return work(trx)
      })
    } catch (error) {
      // The database finds every taken name, including one that the operator command adds without waiting for the lock.
      if (errorCode(error) === '23505') throw new ApiError(409, 'name_taken', 'That name is already in use')
      throw error
    }
  }
}

/** By name, the environments of each too. Only the one with `serviceId`, if that is given. */
async function readServices(trx: Transaction<Database>, serviceId?: string): Promise<Service[]> {
  const services = await trx
    .selectFrom('services')
    .select(['id', 'name', 'created_at as createdAt', 'attributes'])
    .$if(serviceId !== undefined, (select) => select.where('id', '=', serviceId!))
    .orderBy('name')
    .execute()
  const environments = await trx
    .selectFrom('service_environments')
    .select(['id', 'name', 'service_id'])
    .$if(serviceId !== undefined, (select) => select.where('service_id', '=', serviceId!))
    .orderBy('name')
    .execute()
  const { dependsOn, usedBy } = await readDependencies(trx)
  const byService = Map.groupBy(environments, (environment) => environment.service_id)
  return services.map((service) => ({
    ...service,
    environments: (byService.get(service.id) ?? []).map(({ id, name }) => ({ id, name })),
    dependsOn: dependsOn.get(service.id) ?? [],
    usedBy: usedBy.get(service.id) ?? [],
  }))
}

async function readService(trx: Transaction<Database>, serviceId: string): Promise<Service> {
  const [service] = await readServices(trx, serviceId)
  if (!service) throw new NotFoundException()
  return service
}
