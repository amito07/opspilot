import type { Client } from 'pg'

const APP_ROLES = ['opspilot_api', 'opspilot_worker']

/**
 * Tables that belong to no organization, so they may lack `organization_id`. They still need forced row-level
 * security, and app roles get no privilege on them or their schema.
 */
export const GLOBAL_TABLES = [
  'identity.users',
  'identity.sessions',
  'identity.login_attempts',
  'identity.password_resets',
]

/**
 * Policies and SECURITY DEFINER functions that were reviewed and are safe despite breaking a rule.
 * To add one, copy its reported line here with a comment saying why.
 */
const ALLOWED_EXCEPTIONS = new Set<string>([
  // A key is checked before its organization is known. The policy is only for the owner, which no app role can act as.
  'integration_credentials: policy credential_lookup does not limit rows to the current organization',
  // That check. It returns one credential, and only to a caller that already has its secret's hash.
  'opspilot_api can execute security definer function app.find_credential(text,bytea)',
  // A worker looks for a job before it knows the organization. Both policies are only for the owner, as above.
  // They do not fully confine the owner: combined with tenant_isolation, the second even lets it move a job to
  // another organization. The owner's queries on jobs must therefore filter by organization themselves.
  'jobs: policy job_lookup does not limit rows to the current organization',
  'jobs: policy job_claiming does not limit rows to the current organization',
  // That search. It takes one job and returns only its organization, investigation, lease and attempt.
  'opspilot_worker can execute security definer function app.claim_job()',
  // Changes one investigation and its job to cancelled. It filters by the current organization itself.
  'opspilot_api can execute security definer function app.cancel_investigation(uuid)',
  // Accounts, sessions and login attempts belong to no organization. The policies are only for the owner, as
  // above, and the functions below are the only way for an app role to reach these tables.
  'identity.users: policy account_lookup does not limit rows to the current organization',
  'identity.sessions: policy session_access does not limit rows to the current organization',
  'identity.login_attempts: policy attempt_access does not limit rows to the current organization',
  // A session finds its user's organizations before one is chosen. Only for reading, and only for the owner, whose
  // queries on both tables must therefore filter by organization themselves.
  'organizations: policy organization_lookup does not limit rows to the current organization',
  'organization_members: policy member_lookup does not limit rows to the current organization',
  // Returns only a number of seconds.
  'opspilot_api can execute security definer function app.count_login_attempt(text)',
  // Login needs the password hash of one account, found by its exact email.
  'opspilot_api can execute security definer function app.find_login(text)',
  // Needs the account's current password hash.
  'opspilot_api can execute security definer function app.create_session(uuid,text,bytea)',
  // These four act only on the session whose token hash the caller has, and on its user's own memberships.
  'opspilot_api can execute security definer function app.find_session(bytea)',
  'opspilot_api can execute security definer function app.list_organizations(bytea)',
  'opspilot_api can execute security definer function app.switch_organization(bytea,uuid)',
  'opspilot_api can execute security definer function app.end_session(bytea)',
  // Adds emails and names to the members of the current organization, which it filters by itself.
  'opspilot_api can execute security definer function app.list_members()',
  // An invite link is checked before its organization is known. Only for reading, and only for the owner, whose
  // queries on invites must therefore filter by organization or by token hash themselves.
  'invites: policy invite_lookup does not limit rows to the current organization',
  // Accepting an invite creates the account. Only for the owner, and it allows no change to an existing account.
  'identity.users: policy account_creation does not limit rows to the current organization',
  // These need the token hash of an invite that still works. The first returns only its email and whether that has
  // an account. The others take the organization, role and email from the invite, never from the caller.
  'opspilot_api can execute security definer function app.find_invite(bytea)',
  'opspilot_api can execute security definer function app.accept_invite_as_new_user(bytea,text,text,bytea)',
  'opspilot_api can execute security definer function app.accept_invite_as_user(bytea,bytea)',
  // A password reset changes the account's password. Only for the owner, whose rights are limited to that one column.
  'identity.users: policy password_change does not limit rows to the current organization',
  // Reset links belong to an account, not to an organization. Only for the owner, like the sessions.
  'identity.password_resets: policy reset_access does not limit rows to the current organization',
  // Makes a link only for a member of the current organization who is in no other. It filters by itself.
  'opspilot_api can execute security definer function app.issue_password_reset(uuid,uuid,bytea)',
  // These need the token hash of a link, and return only whether it works. The second changes the password of the
  // link's own account, after it has checked the rule for the link again.
  'opspilot_api can execute security definer function app.check_password_reset(bytea)',
  'opspilot_api can execute security definer function app.use_password_reset(bytea,text)',
  // This needs the current password hash of the account, which only `app.find_login` gives for an email.
  'opspilot_api can execute security definer function app.change_password(uuid,text,text,bytea)',
  // Names the people in the audit log, also those who have left. Returns only accounts with an entry in the current
  // organization, which it filters by itself.
  'opspilot_api can execute security definer function app.find_actors(uuid[])',
  // Neither takes an argument. The first creates empty days for telemetry, the second removes only days that are
  // older than the time that database setup has set.
  'opspilot_api can execute security definer function app.create_telemetry_days()',
  'opspilot_api can execute security definer function app.drop_expired_telemetry()',
])

const NOT_SYSTEM_SCHEMA = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'`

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
    and ${NOT_SYSTEM_SCHEMA}
    and (n.nspname <> 'migrations'
      or exists (select from unnest($1::text[]) as other where has_schema_privilege(other, n.oid, 'usage, create')))
  order by name, role`

// App roles have no business in any other schema.
const OPEN_SCHEMAS = `
  select app_role as role, n.nspname as schema
  from pg_namespace n
  cross join unnest($1::text[]) as app_role
  where ${NOT_SYSTEM_SCHEMA} and n.nspname not in ('public', 'app')
    and has_schema_privilege(app_role, n.oid, 'usage, create')
  order by role, schema`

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

// The only condition a permissive policy may use is "the row is the current organization's". Each
// expression Postgres applies must be exactly that: USING, and for new rows WITH CHECK, or USING when
// there is none. An INSERT policy ('a') has only WITH CHECK. Restrictive policies can only narrow.
const OPEN_POLICIES = `
  select case when n.nspname = 'public' then c.relname else n.nspname || '.' || c.relname end as name,
    p.polname as policy
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  cross join lateral format('(%s = app.current_org_id())',
    case when c.oid = 'public.organizations'::regclass then 'id' else 'organization_id' end) as scoped
  where p.polpermissive and ${NOT_SYSTEM_SCHEMA}
    and (
      (p.polcmd <> 'a' and pg_get_expr(p.polqual, p.polrelid) is distinct from scoped)
      or (p.polcmd in ('a', 'w', '*')
        and coalesce(pg_get_expr(p.polwithcheck, p.polrelid), pg_get_expr(p.polqual, p.polrelid))
          is distinct from scoped)
    )
  order by name, policy`

// These run with their owner's rights, so row-level security does not apply to the caller.
// New functions are executable by everyone unless that is revoked.
const DEFINER_FUNCTIONS = `
  select app_role as role, p.oid::regprocedure::text as function
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join unnest($1::text[]) as app_role
  where p.prosecdef and ${NOT_SYSTEM_SCHEMA} and has_function_privilege(app_role, p.oid, 'execute')
  order by role, function`

// Anything a role may SET ROLE to counts, because it can then act with that role's rights.
const ROLE_POWERS = `
  select r.rolname as role, r.rolsuper as superuser, r.rolbypassrls as "bypassesRls",
    array(select other.rolname::text from pg_roles other
      where other.oid <> r.oid and pg_has_role(r.oid, other.oid, 'SET') order by 1) as "canBecome"
  from pg_roles r
  where r.rolname = any ($1)`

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

    // Every table, whether or not a role can reach it today: a later grant must find it protected.
    if (!relation.rlsEnabled) report('row-level security is not enabled')
    if (!relation.rlsForced) report('row-level security is not forced')
    if (!relation.hasPolicy) report('row-level security has no policy')
    // Only `public.organizations` is named without its schema.
    const needsOrganizationId = relation.name !== 'organizations' && !GLOBAL_TABLES.includes(relation.name)
    if (needsOrganizationId && !relation.hasOrganizationId) {
      report('organization_id is missing or nullable')
    }
    if (relation.schema !== 'public' && relation.canAccess) report('an app role can access a table outside public')
  }

  const schemas = await client.query<{ role: string; schema: string }>(OPEN_SCHEMAS, [APP_ROLES])
  for (const { role, schema } of schemas.rows) problems.add(`${role} can use schema ${schema}`)

  const foreignKeys = await client.query<{ name: string; constraint: string }>(UNSCOPED_FOREIGN_KEYS)
  for (const { name, constraint } of foreignKeys.rows) {
    problems.add(`${name}: foreign key ${constraint} does not include organization_id`)
  }

  const reportUnlessAllowed = (problem: string) => {
    if (!ALLOWED_EXCEPTIONS.has(problem)) problems.add(problem)
  }

  const policies = await client.query<{ name: string; policy: string }>(OPEN_POLICIES)
  for (const { name, policy } of policies.rows) {
    reportUnlessAllowed(`${name}: policy ${policy} does not limit rows to the current organization`)
  }

  const functions = await client.query<{ role: string; function: string }>(DEFINER_FUNCTIONS, [APP_ROLES])
  for (const row of functions.rows) {
    reportUnlessAllowed(`${row.role} can execute security definer function ${row.function}`)
  }

  const roles = await client.query<{ role: string; superuser: boolean; bypassesRls: boolean; canBecome: string[] }>(
    ROLE_POWERS,
    [APP_ROLES],
  )
  for (const { role, superuser, bypassesRls, canBecome } of roles.rows) {
    if (superuser) problems.add(`${role} is a superuser`)
    if (bypassesRls) problems.add(`${role} has BYPASSRLS`)
    for (const other of canBecome) problems.add(`${role} can act as role ${other}`)
  }

  const owned = await client.query<{ role: string; object: string }>(OWNED_OBJECTS, [APP_ROLES])
  for (const { role, object } of owned.rows) problems.add(`${role} owns ${object}`)

  return [...problems]
}
