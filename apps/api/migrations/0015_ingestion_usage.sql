-- How much each credential has sent in its current minute, and when it was last used. One row per credential, so there
-- is nothing to clean up.
create table ingestion_usage (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  credential_id uuid not null,
  window_start timestamptz not null,
  records integer not null check (records >= 0),
  last_used_at timestamptz not null,
  unique (organization_id, credential_id),
  foreign key (organization_id, credential_id) references integration_credentials (organization_id, id)
);
alter table ingestion_usage enable row level security;
alter table ingestion_usage force row level security;
create policy tenant_isolation on ingestion_usage
  using (organization_id = app.current_org_id());

grant select,
  insert (organization_id, credential_id, window_start, records, last_used_at),
  update (window_start, records, last_used_at)
  on ingestion_usage to opspilot_api;

-- The same function as in 0003, which now also returns the credential's ID. The result of a function cannot be
-- changed, so it is made again.
drop function app.find_credential(text, bytea);
create function app.find_credential(wanted_key_id text, wanted_hash bytea)
  returns table (credential_id uuid, organization_id uuid, service_id uuid, environment_id uuid, capabilities text[])
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select c.id, c.organization_id, c.service_id, c.environment_id, c.capabilities
    from public.integration_credentials c
    where c.key_id = wanted_key_id and c.secret_hash = wanted_hash
      and c.revoked_at is null and (c.expires_at is null or c.expires_at > now());
  end;
revoke execute on function app.find_credential(text, bytea) from public;
grant execute on function app.find_credential(text, bytea) to opspilot_api;
