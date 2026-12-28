import type { Client } from 'pg'

const APP_ROLES = ['opspilot_api', 'opspilot_worker']

interface RelationForRole {
  name: string
  schema: string
  /** pg_class.relkind: r table, p partitioned table, f foreign table, v view, m materialized view. */
  kind: 'r' | 'p' | 'f' | 'v' | 'm'
  role: string
  rlsEnabled: boolean
  rlsForced: boolean
  hasPolicy: boolean
  hasOrganizationId: boolean
  canAccess: boolean
  forbidden: string[]
}

// The `has_*_privilege` functions count grants on the whole table, on columns and through PUBLIC.
// The `migrations` schema is left out only while no app role can get into it.
const RELATIONS = `
  select case when n.nspname = 'public' then c.relname else n.nspname || '.' || c.relname end as name,
    n.nspname as schema,
    c.relkind as kind,
    app_role as role,
    c.relrowsecurity as "rlsEnabled",
    c.relforcerowsecurity as "rlsForced",
    exists (select from pg_policy p where p.polrelid = c.oid) as "hasPolicy",
    exists (select from pg_attribute a
      where a.attrelid = c.oid and a.attname = 'organization_id' and a.attnotnull) as "hasOrganizationId",
    has_table_privilege(app_role, c.oid, 'select, insert, update, delete, truncate, references, trigger, maintain')
      or has_any_column_privilege(app_role, c.oid, 'select, insert, update, references') as "canAccess",
    array(
      select privilege from unnest(array['TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) as privilege
      where case privilege
        when 'REFERENCES' then has_any_column_privilege(app_role, c.oid, privilege)
        else has_table_privilege(app_role, c.oid, privilege)
      end
    ) as forbidden
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join unnest($1::text[]) as app_role
  where c.relkind in ('r', 'p', 'f', 'v', 'm')
    and n.nspname not in ('pg_catalog', 'information_schema')
    and n.nspname !~ '^pg_(toast|temp)'
    and (n.nspname <> 'migrations'
      or exists (select from unnest($1::text[]) as other where has_schema_privilege(other, n.oid, 'usage, create')))
  order by name, role`

// A tenant table's key is the column that names the organization. A foreign key between two of them
// must match key to key, or a row could point into another organization.
const UNSCOPED_FOREIGN_KEYS = `
  with tenant_key as (
    select c.oid as relation, a.attnum
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and not a.attisdropped
    where a.attname = case when c.oid = 'public.organizations'::regclass then 'id' else 'organization_id' end
  )
  select case when n.nspname = 'public' then c.relname else n.nspname || '.' || c.relname end as name,
    k.conname as constraint
  from pg_constraint k
  join pg_class c on c.oid = k.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  join tenant_key source on source.relation = k.conrelid
  join tenant_key target on target.relation = k.confrelid
  where k.contype = 'f'
    and not exists (select from unnest(k.conkey, k.confkey) as pair (source_column, target_column)
      where pair.source_column = source.attnum and pair.target_column = target.attnum)
  order by name, k.conname`

const OWNED_OBJECTS = `
  select r.rolname as role, pg_describe_object(d.classid, d.objid, d.objsubid) as object
  from pg_shdepend d
  join pg_roles r on r.oid = d.refobjid
  where d.refclassid = 'pg_authid'::regclass and d.deptype = 'o' and r.rolname = any ($1)
    and d.dbid in (0, (select oid from pg_database where datname = current_database()))
  order by role, object`

/** Lists everything that could let an app role reach another organization's data, one line each. */
export async function findUnprotected(client: Client): Promise<string[]> {
  const problems = new Set<string>()

  const relations = await client.query<RelationForRole>(RELATIONS, [APP_ROLES])
  for (const relation of relations.rows) {
    const report = (problem: string) => problems.add(`${relation.name}: ${problem}`)
    for (const privilege of relation.forbidden) report(`${relation.role} has ${privilege}`)

    // Views can read past row-level security, so app roles get none at all.
    if (relation.kind === 'v' || relation.kind === 'm') {
      const view = relation.kind === 'v' ? 'view' : 'materialized view'
      if (relation.canAccess) report(`${relation.role} can access a ${view}`)
      continue
    }

    if (relation.canAccess) {
      if (!relation.rlsEnabled) report('row-level security is not enabled')
      if (!relation.rlsForced) report('row-level security is not forced')
      if (!relation.hasPolicy) report('row-level security has no policy')
    }
    if (relation.schema === 'public' && relation.name !== 'organizations' && !relation.hasOrganizationId) {
      report('organization_id is missing or nullable')
    }
  }

  const foreignKeys = await client.query<{ name: string; constraint: string }>(UNSCOPED_FOREIGN_KEYS)
  for (const { name, constraint } of foreignKeys.rows) {
    problems.add(`${name}: foreign key ${constraint} does not include organization_id`)
  }

  const owned = await client.query<{ role: string; object: string }>(OWNED_OBJECTS, [APP_ROLES])
  for (const { role, object } of owned.rows) problems.add(`${role} owns ${object}`)

  return [...problems]
}
