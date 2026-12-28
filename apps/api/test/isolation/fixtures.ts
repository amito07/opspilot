import { randomBytes } from 'node:crypto'

export type Write = 'insert' | 'update' | 'delete'

export interface Fixture {
  /** The column that says which organization a row belongs to. */
  tenantColumn: 'id' | 'organization_id'
  /** The other tenant tables a row points to. Checked against the foreign keys. */
  parents: string[]
  /** A new valid row. `ids` holds one row id per table, for the parents. */
  row(organizationId: string, ids: Record<string, string>): Record<string, unknown>
  /** New values for an update attempt. Use columns the app roles may update, if there are any. */
  change(): Record<string, unknown>
  /** The writes each app role is granted. Checked against the database. */
  writes: { opspilot_api: Write[]; opspilot_worker: Write[] }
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
    writes: { opspilot_api: ['update'], opspilot_worker: [] },
  },
  services: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId) => ({ organization_id: organizationId, name: randomName() }),
    change: () => ({ name: randomName() }),
    writes: { opspilot_api: ['insert', 'update'], opspilot_worker: [] },
  },
  service_environments: {
    tenantColumn: 'organization_id',
    parents: ['services'],
    row: (organizationId, ids) => ({ organization_id: organizationId, service_id: ids.services, name: randomName() }),
    change: () => ({ name: randomName() }),
    writes: { opspilot_api: ['insert'], opspilot_worker: [] },
  },
}
