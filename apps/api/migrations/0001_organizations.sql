create schema app;
grant usage on schema app to opspilot_api, opspilot_worker;

-- After a transaction ends, Postgres resets the setting to '' rather than null.
create function app.current_org_id() returns uuid
  language sql stable parallel safe
  return nullif(current_setting('app.org_id', true), '')::uuid;

create table organizations (
  id uuid primary key default uuidv7(),
  name text not null check (length(trim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);
alter table organizations enable row level security;
alter table organizations force row level security;
create policy tenant_isolation on organizations
  using (id = app.current_org_id());

grant select, update (name) on organizations to opspilot_api;
grant select on organizations to opspilot_worker;
