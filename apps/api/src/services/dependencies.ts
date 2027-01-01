import { type Transaction } from 'kysely'
import { type Actor, recordAudit } from '../audit/audit.js'
import type { Database } from '../database/schema.js'
import { invalidField } from '../http/input.js'

export const MAX_DEPENDENCIES = 20

export interface NamedService {
  id: string
  name: string
}

/** Both by the ID of the service, and both by name. */
export interface Dependencies {
  dependsOn: Map<string, NamedService[]>
  usedBy: Map<string, NamedService[]>
}

/** Who calls whom in the organization. */
export async function readDependencies(trx: Transaction<Database>): Promise<Dependencies> {
  const rows = await trx
    .selectFrom('service_dependencies as d')
    .innerJoin('services as caller', 'caller.id', 'd.service_id')
    .innerJoin('services as called', 'called.id', 'd.depends_on_id')
    .select(['caller.id as callerId', 'caller.name as callerName', 'called.id as calledId', 'called.name as calledName'])
    .orderBy('caller.name')
    .orderBy('called.name')
    .execute()
  const found: Dependencies = { dependsOn: new Map(), usedBy: new Map() }
  const add = (map: Map<string, NamedService[]>, id: string, other: NamedService) =>
    map.set(id, [...(map.get(id) ?? []), other])
  for (const { callerId, callerName, calledId, calledName } of rows) {
    add(found.dependsOn, callerId, { id: calledId, name: calledName })
    add(found.usedBy, calledId, { id: callerId, name: callerName })
  }
  return found
}

/**
 * Replaces the services that this one calls. Call it with the organization locked. `serviceId` must be as the database
 * writes it.
 */
export async function replaceDependencies(
  trx: Transaction<Database>,
  input: { organizationId: string; actor: Actor; serviceId: string; dependsOn: string[] },
): Promise<void> {
  const { organizationId, actor, serviceId, dependsOn } = input
  const wanted = dependsOn.length
    ? await trx.selectFrom('services').select(['id', 'name']).where('id', 'in', dependsOn).orderBy('name').execute()
    : []
  // Fewer were found for a double, an unknown one and one of another organization.
  if (wanted.length !== dependsOn.length || wanted.length > MAX_DEPENDENCIES || wanted.some(({ id }) => id === serviceId)) {
    throw invalidDependencies()
  }
  const current = (await readDependencies(trx)).dependsOn.get(serviceId) ?? []
  const added = wanted.filter(({ id }) => !current.some((other) => other.id === id))
  const removed = current.filter(({ id }) => !wanted.some((other) => other.id === id))
  if (added.length === 0 && removed.length === 0) return
  if (removed.length > 0) {
    await trx
      .deleteFrom('service_dependencies')
      .where('service_id', '=', serviceId)
      .where('depends_on_id', 'in', removed.map(({ id }) => id))
      .execute()
  }
  if (added.length > 0) {
    await trx
      .insertInto('service_dependencies')
      .values(added.map(({ id }) => ({ organization_id: organizationId, service_id: serviceId, depends_on_id: id })))
      .execute()
  }
  await recordAudit(trx, {
    organizationId,
    actor,
    action: 'service.dependencies_changed',
    targetId: serviceId,
    details: { added: added.map(({ name }) => name), removed: removed.map(({ name }) => name) },
  })
}

export function invalidDependencies() {
  return invalidField(
    'dependsOn',
    `must be a list of up to ${MAX_DEPENDENCIES} different IDs of other services of the organization`,
  )
}
