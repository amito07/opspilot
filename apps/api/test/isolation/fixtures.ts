import { randomBytes } from 'node:crypto'

export type Write = 'insert' | 'update' | 'delete'
export type Grant = 'select' | Write

export interface Fixture {
  /** The column that says which organization a row belongs to. */
  tenantColumn: 'id' | 'organization_id'
  /** The other tenant tables a row points to. Checked against the foreign keys. */
  parents: string[]
  /** A new valid row. `ids` holds one row id per table, for the parents. */
  row(organizationId: string, ids: Record<string, string>): Record<string, unknown>
  /** New values for an update attempt. Use columns the app roles may update, if there are any. */
  change(): Record<string, unknown>
  /** Like `change`, but safe to write to many rows at once: no unique column, where one can be updated. */
  bulkChange(): Record<string, unknown>
  /** What each app role is granted. Checked against the database. */
  grants: { opspilot_api: Grant[]; opspilot_worker: Grant[] }
}

export function randomName(): string {
  return `test-${randomBytes(8).toString('hex')}`
}

/** One entry for every table in `public`, parents before the tables that point to them. */
export const fixtures: Record<string, Fixture> = {
  organizations: {
    tenantColumn: 'id',
    parents: [],
    row: (organizationId) => ({ id: organizationId, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ name: randomName() }),
    grants: { opspilot_api: ['select', 'update'], opspilot_worker: ['select'] },
  },
  services: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId) => ({ organization_id: organizationId, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ updated_at: new Date(0) }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: ['select'] },
  },
  service_environments: {
    tenantColumn: 'organization_id',
    parents: ['services'],
    row: (organizationId, ids) => ({ organization_id: organizationId, service_id: ids.services, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ name: randomName() }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: ['select'] },
  },
  integration_credentials: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      key_id: randomBytes(8).toString('hex'),
      secret_hash: randomBytes(32),
      capabilities: ['logs'],
    }),
    change: () => ({ revoked_at: new Date() }),
    bulkChange: () => ({ revoked_at: new Date() }),
    grants: { opspilot_api: [], opspilot_worker: [] },
  },
  application_logs: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      timestamp: new Date(),
      severity: 'ERROR',
      message: randomName(),
    }),
    change: () => ({ message: randomName() }),
    bulkChange: () => ({ message: randomName() }),
    grants: { opspilot_api: ['insert'], opspilot_worker: ['select'] },
  },
  metric_samples: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      timestamp: new Date(),
      name: randomName(),
      type: 'gauge',
      value: 1,
    }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ name: randomName() }),
    grants: { opspilot_api: ['insert'], opspilot_worker: ['select'] },
  },
}
