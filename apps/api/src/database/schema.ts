import type { ColumnType, Generated } from 'kysely'

/** May be left out of an insert. */
type OptionalDate = ColumnType<Date | null, Date | null | undefined>

export interface OrganizationsTable {
  id: Generated<string>
  name: string
  created_at: Generated<Date>
}

export interface OrganizationMembersTable {
  id: Generated<string>
  organization_id: string
  user_id: string
  role: string
  created_at: Generated<Date>
}

export interface InvitesTable {
  id: Generated<string>
  organization_id: string
  email: string
  role: string
  /** The API role may write it but not read it. */
  token_hash: ColumnType<never, Buffer, never>
  /** Null for the operator. */
  created_by: string | null
  expires_at: Generated<Date>
  accepted_at: OptionalDate
  replaced_at: OptionalDate
  created_at: Generated<Date>
}

export interface ServicesTable {
  id: Generated<string>
  organization_id: string
  name: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
  /** Names of attributes that the service may send in addition to the fixed list. */
  attributes: Generated<string[]>
}

export interface ServiceEnvironmentsTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  name: string
  created_at: Generated<Date>
}

/** `service_id` calls `depends_on_id`. */
export interface ServiceDependenciesTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  depends_on_id: string
  created_at: Generated<Date>
}

export interface IntegrationCredentialsTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  key_id: string
  /** The API role may write it but not read it. */
  secret_hash: ColumnType<never, Buffer, never>
  capabilities: string[]
  created_at: Generated<Date>
  expires_at: OptionalDate
  revoked_at: OptionalDate
}

export interface IngestionUsageTable {
  id: Generated<string>
  organization_id: string
  credential_id: string
  /** The start of the minute in which `records` were counted. */
  window_start: Date
  records: number
  last_used_at: Date
}

interface TelemetryTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  timestamp: Date
  /** The same for a record that is sent again. */
  record_key: Generated<Buffer>
  received_at: Generated<Date>
}

interface WithAttributes {
  /** Written as JSON text. */
  attributes: ColumnType<Record<string, unknown>, string>
}

export interface ApplicationLogsTable extends TelemetryTable, WithAttributes {
  severity: string
  message: string
  trace_id: string | null
  span_id: string | null
}

export interface MetricSeriesTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  /** The start of the UTC day on which the series arrived. */
  timestamp: Date
  record_key: Buffer
}

export interface IngestionRejectionsTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  source: string
  reason: string
  field: string | null
  /** A bigint, which arrives as text. */
  count: ColumnType<string, number, number>
  first_seen_at: Generated<Date>
  last_seen_at: Generated<Date>
}

export interface DeploymentEventsTable extends TelemetryTable {
  version: string
  status: string
  description: string | null
}

export interface MetricSamplesTable extends TelemetryTable, WithAttributes {
  name: string
  type: string
  value: number
  unit: string | null
}

export interface IncidentsTable {
  id: Generated<string>
  organization_id: string
  /** Counts up from 1 in each organization. */
  number: number
  service_id: string
  environment_id: string
  title: string
  severity: string
  status: Generated<string>
  window_start: Date
  window_end: Date
  created_at: Generated<Date>
}

export interface IncidentCommentsTable {
  id: Generated<string>
  organization_id: string
  incident_id: string
  author_id: string
  body: string
  created_at: Generated<Date>
}

export interface InvestigationsTable {
  id: Generated<string>
  organization_id: string
  incident_id: string
  /** Null for the operator. */
  idempotency_key: string | null
  /** The earlier investigation that this one follows up on. */
  parent_investigation_id: string | null
  note: string | null
  status: Generated<string>
  error_code: string | null
  started_at: OptionalDate
  finished_at: OptionalDate
  created_at: Generated<Date>
}

export interface InvestigationStepsTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  run_id: string
  attempt: number
  position: number
  kind: string
  tool: string | null
  service: string | null
  status: string
  evidence_count: number | null
  started_at: Date
  finished_at: Generated<Date>
}

export interface InvestigationEvidenceTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  label: string
  source: string
  summary: string
  excerpt: string | null
  /** Written as JSON text. */
  query: ColumnType<Record<string, unknown>, string>
  source_ids: string[]
  /** All matching records. `source_ids` names only a few of them. */
  record_count: number
  created_at: Generated<Date>
}

export interface InvestigationHypothesesTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  position: number
  statement: string
  strength: string
  created_at: Generated<Date>
}

export interface HypothesisReviewsTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  hypothesis_id: string
  reviewer_id: string
  decision: string
  note: string | null
  created_at: Generated<Date>
}

export interface HypothesisEvidenceTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  hypothesis_id: string
  evidence_id: string
  relation: string
  created_at: Generated<Date>
}

export interface InvestigationReportsTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  schema_version: number
  /** Written as JSON text. */
  content: ColumnType<Record<string, unknown>, string>
  created_at: Generated<Date>
}

export interface JobsTable {
  id: Generated<string>
  organization_id: string
  investigation_id: string
  status: Generated<string>
  attempts: Generated<number>
  run_after: Generated<Date>
  lease_token: string | null
  lease_expires_at: OptionalDate
  started_at: OptionalDate
  finished_at: OptionalDate
  created_at: Generated<Date>
}

export interface AuditEventsTable {
  /** Set by the database, like `created_at`. The app roles may not choose them. */
  id: Generated<string>
  organization_id: string
  actor_type: 'user' | 'operator' | 'system'
  /** Only for a user. */
  actor_id: string | null
  action: string
  target_id: string
  incident_id: string | null
  /** Written as JSON text. */
  details: ColumnType<Record<string, unknown>, string>
  created_at: Generated<Date>
}

/**
 * The tables as Kysely sees them. The SQL migrations are the source of truth. The `identity` tables are
 * left out, because only the functions in 0006_accounts.sql and later files may use them.
 */
export interface Database {
  organizations: OrganizationsTable
  organization_members: OrganizationMembersTable
  invites: InvitesTable
  services: ServicesTable
  service_environments: ServiceEnvironmentsTable
  service_dependencies: ServiceDependenciesTable
  integration_credentials: IntegrationCredentialsTable
  ingestion_usage: IngestionUsageTable
  application_logs: ApplicationLogsTable
  metric_samples: MetricSamplesTable
  deployment_events: DeploymentEventsTable
  metric_series: MetricSeriesTable
  ingestion_rejections: IngestionRejectionsTable
  incidents: IncidentsTable
  incident_comments: IncidentCommentsTable
  investigations: InvestigationsTable
  investigation_steps: InvestigationStepsTable
  investigation_evidence: InvestigationEvidenceTable
  investigation_hypotheses: InvestigationHypothesesTable
  hypothesis_reviews: HypothesisReviewsTable
  hypothesis_evidence: HypothesisEvidenceTable
  investigation_reports: InvestigationReportsTable
  jobs: JobsTable
  audit_events: AuditEventsTable
}
