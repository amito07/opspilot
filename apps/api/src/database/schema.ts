import type { ColumnType, Generated } from 'kysely'

/** May be left out of an insert. */
type OptionalDate = ColumnType<Date | null, Date | null | undefined>

export interface OrganizationsTable {
  id: Generated<string>
  name: string
  created_at: Generated<Date>
}

export interface ServicesTable {
  id: Generated<string>
  organization_id: string
  name: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ServiceEnvironmentsTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  name: string
  created_at: Generated<Date>
}

export interface IntegrationCredentialsTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  key_id: string
  secret_hash: Buffer
  capabilities: string[]
  created_at: Generated<Date>
  expires_at: OptionalDate
  revoked_at: OptionalDate
}

interface TelemetryTable {
  id: Generated<string>
  organization_id: string
  service_id: string
  environment_id: string
  timestamp: Date
  /** Written as JSON text. */
  attributes: ColumnType<Record<string, unknown>, string>
  received_at: Generated<Date>
}

export interface ApplicationLogsTable extends TelemetryTable {
  severity: string
  message: string
  trace_id: string | null
  span_id: string | null
}

export interface MetricSamplesTable extends TelemetryTable {
  name: string
  type: string
  value: number
  unit: string | null
}

/** The tables as Kysely sees them. The SQL migrations are the source of truth. */
export interface Database {
  organizations: OrganizationsTable
  services: ServicesTable
  service_environments: ServiceEnvironmentsTable
  integration_credentials: IntegrationCredentialsTable
  application_logs: ApplicationLogsTable
  metric_samples: MetricSamplesTable
}
