import { randomBytes } from 'node:crypto'

export type Write = 'insert' | 'update' | 'delete'
export type Grant = 'select' | Write

export interface Fixture {
  /** The column that says which organization a row belongs to. */
  tenantColumn: 'id' | 'organization_id'
  /** The other tenant tables a row points to. Checked against the foreign keys. */
  parents: string[]
  /** A new valid row. `ids` holds one row id per table, for the parents, and the id of an account as `user`. */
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
  organization_members: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId, ids) => ({ organization_id: organizationId, user_id: ids.user, role: 'viewer' }),
    change: () => ({ role: 'admin' }),
    bulkChange: () => ({ role: 'admin' }),
    grants: { opspilot_api: ['select', 'update', 'delete'], opspilot_worker: [] },
  },
  invites: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      email: `${randomName()}@example.com`,
      role: 'viewer',
      token_hash: randomBytes(32),
      created_by: ids.user,
    }),
    change: () => ({ replaced_at: new Date() }),
    bulkChange: () => ({ replaced_at: new Date() }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: [] },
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
  incidents: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      title: randomName(),
      severity: 'sev2',
      window_start: new Date('2026-01-01T10:00:00Z'),
      window_end: new Date('2026-01-01T11:00:00Z'),
    }),
    change: () => ({ title: randomName() }),
    bulkChange: () => ({ title: randomName() }),
    grants: { opspilot_api: [], opspilot_worker: ['select'] },
  },
  investigations: {
    tenantColumn: 'organization_id',
    parents: ['incidents'],
    row: (organizationId, ids) => ({ organization_id: organizationId, incident_id: ids.incidents }),
    change: () => ({ status: 'failed', error_code: randomName(), started_at: new Date(), finished_at: new Date() }),
    bulkChange: () => ({ status: 'failed' }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'update'] },
  },
  investigation_evidence: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      label: 'E1',
      source: 'logs',
      summary: randomName(),
      query: {},
      source_ids: [ids.application_logs],
      record_count: 1,
    }),
    change: () => ({ summary: randomName() }),
    bulkChange: () => ({ summary: randomName() }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'insert'] },
  },
  investigation_hypotheses: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      position: 1,
      statement: randomName(),
      strength: 'moderate',
    }),
    change: () => ({ statement: randomName() }),
    bulkChange: () => ({ statement: randomName() }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'insert'] },
  },
  hypothesis_evidence: {
    tenantColumn: 'organization_id',
    parents: ['investigation_hypotheses', 'investigation_evidence'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      hypothesis_id: ids.investigation_hypotheses,
      evidence_id: ids.investigation_evidence,
      relation: 'supports',
    }),
    change: () => ({ relation: 'contradicts' }),
    bulkChange: () => ({ relation: 'contradicts' }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'insert'] },
  },
  investigation_reports: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      schema_version: 1,
      content: {},
    }),
    change: () => ({ content: { changed: true } }),
    bulkChange: () => ({ content: { changed: true } }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'insert'] },
  },
  jobs: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    // Already finished, so that nothing can claim it.
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      status: 'succeeded',
    }),
    change: () => ({ status: 'failed', finished_at: new Date() }),
    bulkChange: () => ({ finished_at: new Date() }),
    grants: { opspilot_api: [], opspilot_worker: ['select', 'update'] },
  },
}
