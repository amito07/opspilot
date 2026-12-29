-- Lets child rows prove that an environment belongs to their service.
alter table service_environments add unique (organization_id, service_id, id);

create table integration_credentials (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  key_id text not null unique check (key_id ~ '^[0-9a-f]{16}$'),
  secret_hash bytea not null check (octet_length(secret_hash) = 32),
  capabilities text[] not null
    check (cardinality(capabilities) > 0 and capabilities <@ array['logs', 'metrics', 'deployments']),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  unique (organization_id, id),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
alter table integration_credentials enable row level security;
alter table integration_credentials force row level security;
create policy tenant_isolation on integration_credentials
  using (organization_id = app.current_org_id());

-- A credential is checked before the organization is known. Only the owner, which app.find_credential
-- runs as, can look across organizations, and only in this table.
create policy credential_lookup on integration_credentials for select to opspilot_migrator using (true);

create function app.find_credential(wanted_key_id text, wanted_hash bytea)
  returns table (organization_id uuid, service_id uuid, environment_id uuid, capabilities text[])
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select c.organization_id, c.service_id, c.environment_id, c.capabilities
    from public.integration_credentials c
    where c.key_id = wanted_key_id and c.secret_hash = wanted_hash
      and c.revoked_at is null and (c.expires_at is null or c.expires_at > now());
  end;
revoke execute on function app.find_credential(text, bytea) from public;
grant execute on function app.find_credential(text, bytea) to opspilot_api;
