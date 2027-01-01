-- Deployments are kept by day and removed like the other telemetry. See 0014.
create table deployment_events (
  id uuid not null default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  record_key bytea not null default uuid_send(gen_random_uuid()) check (octet_length(record_key) between 16 and 32),
  version text not null,
  status text not null check (status in ('started', 'succeeded', 'failed', 'rolled_back')),
  description text,
  received_at timestamptz not null default now(),
  constraint deployment_events_key primary key (id, timestamp),
  constraint deployment_events_once unique (organization_id, service_id, environment_id, timestamp, record_key),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
) partition by range (timestamp);
alter table deployment_events enable row level security;
alter table deployment_events force row level security;
create policy tenant_isolation on deployment_events
  using (organization_id = app.current_org_id());

grant insert on deployment_events to opspilot_api;
grant select on deployment_events to opspilot_worker;

select app.create_telemetry_days();
