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

/** The tables as Kysely sees them. The SQL migrations are the source of truth. */
export interface Database {
  organizations: OrganizationsTable
  services: ServicesTable
  service_environments: ServiceEnvironmentsTable
}
