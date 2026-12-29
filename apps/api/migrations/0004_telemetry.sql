create table application_logs (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  severity text not null check (severity in ('TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  message text not null,
  trace_id text,
  span_id text,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
create index on application_logs (organization_id, service_id, environment_id, timestamp);
alter table application_logs enable row level security;
alter table application_logs force row level security;
create policy tenant_isolation on application_logs
  using (organization_id = app.current_org_id());

grant insert on application_logs to opspilot_api;
grant select on application_logs to opspilot_worker;

create table metric_samples (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  name text not null,
  type text not null check (type in ('gauge', 'delta')),
  value double precision not null,
  unit text,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
create index on metric_samples (organization_id, service_id, environment_id, timestamp);
alter table metric_samples enable row level security;
alter table metric_samples force row level security;
create policy tenant_isolation on metric_samples
  using (organization_id = app.current_org_id());

grant insert on metric_samples to opspilot_api;
grant select on metric_samples to opspilot_worker;
