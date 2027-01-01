import { randomBytes, randomInt, randomUUID } from 'node:crypto'

export type Write = 'insert' | 'update' | 'delete'
export type Grant = 'select' | Write

export type Role = 'opspilot_api' | 'opspilot_worker'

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
  /** The columns each app role may set in a new row. Checked against the database. */
  insertable: { opspilot_api: string[] | 'all'; opspilot_worker: string[] | 'all' }
  /** The columns each app role may update. Checked against the database. */
  updatable: { opspilot_api: string[]; opspilot_worker: string[] }
  /** Columns that a role with `select` must still not read. */
  hidden?: { opspilot_api?: string[]; opspilot_worker?: string[] }
  /** The row an app role inserts, if it may set fewer columns than `row` does, or other values. */
  appRow?(organizationId: string, ids: Record<string, string>, role: Role): Record<string, unknown>
}

export function randomName(): string {
  return `test-${randomBytes(8).toString('hex')}`
}

// Without `id` and `created_at`, which decide an entry's place in the log.
const AUDIT_COLUMNS = ['organization_id', 'actor_type', 'actor_id', 'action', 'target_id', 'incident_id', 'details']

/** One entry for every table in `public`, parents before the tables that point to them. */
export const fixtures: Record<string, Fixture> = {
  organizations: {
    tenantColumn: 'id',
    parents: [],
    row: (organizationId) => ({ id: organizationId, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ name: randomName() }),
    grants: { opspilot_api: ['select', 'update'], opspilot_worker: ['select'] },
    insertable: { opspilot_api: [], opspilot_worker: [] },
    updatable: { opspilot_api: ['name'], opspilot_worker: [] },
  },
  organization_members: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId, ids) => ({ organization_id: organizationId, user_id: ids.user, role: 'viewer' }),
    change: () => ({ role: 'admin' }),
    bulkChange: () => ({ role: 'admin' }),
    grants: { opspilot_api: ['select', 'update', 'delete'], opspilot_worker: [] },
    insertable: { opspilot_api: [], opspilot_worker: [] },
    updatable: { opspilot_api: ['role'], opspilot_worker: [] },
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
    insertable: { opspilot_api: ['organization_id', 'email', 'role', 'token_hash', 'created_by'], opspilot_worker: [] },
    updatable: { opspilot_api: ['replaced_at'], opspilot_worker: [] },
    hidden: { opspilot_api: ['token_hash'] },
  },
  services: {
    tenantColumn: 'organization_id',
    parents: [],
    row: (organizationId) => ({ organization_id: organizationId, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ updated_at: new Date(0) }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: ['select'] },
    insertable: { opspilot_api: 'all', opspilot_worker: [] },
    updatable: { opspilot_api: ['name', 'updated_at', 'attributes'], opspilot_worker: [] },
  },
  service_environments: {
    tenantColumn: 'organization_id',
    parents: ['services'],
    row: (organizationId, ids) => ({ organization_id: organizationId, service_id: ids.services, name: randomName() }),
    change: () => ({ name: randomName() }),
    bulkChange: () => ({ name: randomName() }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: ['select'] },
    insertable: { opspilot_api: 'all', opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  service_dependencies: {
    tenantColumn: 'organization_id',
    parents: ['services'],
    // On itself, because each organization here has only one service. The API refuses that, the table does not.
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      depends_on_id: ids.services,
    }),
    change: () => ({ created_at: new Date() }),
    bulkChange: () => ({ created_at: new Date() }),
    grants: { opspilot_api: ['select', 'insert', 'delete'], opspilot_worker: ['select'] },
    insertable: { opspilot_api: ['organization_id', 'service_id', 'depends_on_id'], opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: [] },
    insertable: {
      opspilot_api: [
        'organization_id',
        'service_id',
        'environment_id',
        'key_id',
        'secret_hash',
        'capabilities',
        'expires_at',
      ],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: ['revoked_at'], opspilot_worker: [] },
    hidden: { opspilot_api: ['secret_hash'] },
  },
  ingestion_usage: {
    tenantColumn: 'organization_id',
    parents: ['integration_credentials'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      credential_id: ids.integration_credentials,
      window_start: new Date(),
      records: 1,
      last_used_at: new Date(),
    }),
    change: () => ({ records: 2 }),
    bulkChange: () => ({ records: 2 }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: [] },
    insertable: {
      opspilot_api: ['organization_id', 'credential_id', 'window_start', 'records', 'last_used_at'],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: ['window_start', 'records', 'last_used_at'], opspilot_worker: [] },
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
    insertable: { opspilot_api: 'all', opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    insertable: { opspilot_api: 'all', opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  deployment_events: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      timestamp: new Date(),
      version: randomName(),
      status: 'succeeded',
    }),
    change: () => ({ version: randomName() }),
    bulkChange: () => ({ version: randomName() }),
    grants: { opspilot_api: ['insert'], opspilot_worker: ['select'] },
    insertable: { opspilot_api: 'all', opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  metric_series: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      timestamp: new Date().toISOString().slice(0, 10) + 'T00:00:00Z',
      record_key: randomBytes(32),
    }),
    change: () => ({ record_key: randomBytes(32) }),
    bulkChange: () => ({ record_key: randomBytes(32) }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: [] },
    insertable: {
      opspilot_api: ['organization_id', 'service_id', 'environment_id', 'timestamp', 'record_key'],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  ingestion_rejections: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      source: 'logs',
      reason: 'invalid_record',
      count: 1,
    }),
    change: () => ({ count: 2 }),
    bulkChange: () => ({ count: 2 }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: [] },
    insertable: {
      opspilot_api: ['organization_id', 'service_id', 'environment_id', 'source', 'reason', 'field', 'count'],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: ['count', 'last_seen_at'], opspilot_worker: [] },
  },
  incidents: {
    tenantColumn: 'organization_id',
    parents: ['service_environments'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      service_id: ids.services,
      environment_id: ids.service_environments,
      // Random, or a second row for one organization would break the unique key instead of what a test is about.
      number: randomInt(1, 2 ** 31),
      title: randomName(),
      severity: 'sev2',
      window_start: new Date('2026-01-01T10:00:00Z'),
      window_end: new Date('2026-01-01T11:00:00Z'),
    }),
    change: () => ({ title: randomName() }),
    bulkChange: () => ({ title: randomName() }),
    grants: { opspilot_api: ['select', 'insert', 'update'], opspilot_worker: ['select'] },
    insertable: {
      opspilot_api: [
        'organization_id',
        'number',
        'service_id',
        'environment_id',
        'title',
        'severity',
        'window_start',
        'window_end',
      ],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: ['title', 'severity', 'status'], opspilot_worker: [] },
  },
  incident_comments: {
    tenantColumn: 'organization_id',
    parents: ['incidents'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      incident_id: ids.incidents,
      author_id: ids.user,
      body: randomName(),
    }),
    change: () => ({ body: randomName() }),
    bulkChange: () => ({ body: randomName() }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: [] },
    insertable: { opspilot_api: ['organization_id', 'incident_id', 'author_id', 'body'], opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  investigations: {
    tenantColumn: 'organization_id',
    parents: ['incidents', 'investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      incident_id: ids.incidents,
      // None while the organization has no investigation yet.
      parent_investigation_id: ids.investigations ?? null,
    }),
    change: () => ({ status: 'failed', error_code: randomName(), started_at: new Date(), finished_at: new Date() }),
    bulkChange: () => ({ status: 'failed' }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: ['select', 'update'] },
    insertable: {
      opspilot_api: ['organization_id', 'incident_id', 'idempotency_key', 'parent_investigation_id', 'note'],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: [], opspilot_worker: ['status', 'error_code', 'started_at', 'finished_at'] },
  },
  investigation_steps: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      run_id: randomUUID(),
      attempt: 1,
      position: 1,
      kind: 'first_look',
      status: 'succeeded',
      started_at: new Date(),
    }),
    change: () => ({ status: 'failed' }),
    bulkChange: () => ({ status: 'failed' }),
    grants: { opspilot_api: ['select'], opspilot_worker: ['select', 'insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  llm_calls: {
    tenantColumn: 'organization_id',
    parents: ['investigations'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      attempt: 1,
      purpose: 'plan',
      duration_ms: 1,
      outcome: 'ok',
    }),
    change: () => ({ outcome: 'timeout' }),
    bulkChange: () => ({ outcome: 'timeout' }),
    grants: { opspilot_api: [], opspilot_worker: ['insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    grants: { opspilot_api: ['select'], opspilot_worker: ['select', 'insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    grants: { opspilot_api: ['select'], opspilot_worker: ['select', 'insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
  hypothesis_reviews: {
    tenantColumn: 'organization_id',
    parents: ['investigation_hypotheses'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      investigation_id: ids.investigations,
      hypothesis_id: ids.investigation_hypotheses,
      reviewer_id: ids.user,
      decision: 'accepted',
      note: randomName(),
    }),
    change: () => ({ note: randomName() }),
    bulkChange: () => ({ note: randomName() }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: ['select'] },
    insertable: {
      opspilot_api: ['organization_id', 'investigation_id', 'hypothesis_id', 'reviewer_id', 'decision', 'note'],
      opspilot_worker: [],
    },
    updatable: { opspilot_api: [], opspilot_worker: [] },
    hidden: { opspilot_worker: ['investigation_id', 'reviewer_id', 'note', 'created_at'] },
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
    grants: { opspilot_api: ['select'], opspilot_worker: ['select', 'insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    grants: { opspilot_api: ['select'], opspilot_worker: ['select', 'insert'] },
    insertable: { opspilot_api: [], opspilot_worker: 'all' },
    updatable: { opspilot_api: [], opspilot_worker: [] },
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
    // Without `status`, so it could be claimed, but every such row is refused or rolled back.
    appRow: (organizationId, ids) => ({ organization_id: organizationId, investigation_id: ids.investigations }),
    grants: { opspilot_api: ['insert'], opspilot_worker: ['select', 'update'] },
    insertable: { opspilot_api: ['organization_id', 'investigation_id'], opspilot_worker: [] },
    updatable: { opspilot_api: [], opspilot_worker: ['status', 'finished_at', 'attempts', 'run_after', 'lease_token', 'lease_expires_at'] },
  },
  audit_events: {
    tenantColumn: 'organization_id',
    parents: ['incidents'],
    row: (organizationId, ids) => ({
      organization_id: organizationId,
      actor_type: 'user',
      actor_id: ids.user,
      action: 'incident.updated',
      target_id: ids.incidents,
      incident_id: ids.incidents,
      details: { fields: ['severity'] },
    }),
    appRow: (organizationId, ids, role) => ({
      organization_id: organizationId,
      ...(role === 'opspilot_api' ? { actor_type: 'user', actor_id: ids.user } : { actor_type: 'system' }),
      action: 'incident.updated',
      target_id: ids.incidents,
      incident_id: ids.incidents,
      details: {},
    }),
    change: () => ({ details: {} }),
    bulkChange: () => ({ details: {} }),
    grants: { opspilot_api: ['select', 'insert'], opspilot_worker: ['insert'] },
    insertable: { opspilot_api: AUDIT_COLUMNS, opspilot_worker: AUDIT_COLUMNS },
    updatable: { opspilot_api: [], opspilot_worker: [] },
  },
}
