import type { Generated } from 'kysely'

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
  expires_at: Date | null | undefined
  revoked_at: Date | null | undefined
}

/** The tables as Kysely sees them. The SQL migrations are the source of truth. */
export interface Database {
  organizations: OrganizationsTable
  services: ServicesTable
  service_environments: ServiceEnvironmentsTable
  integration_credentials: IntegrationCredentialsTable
}
