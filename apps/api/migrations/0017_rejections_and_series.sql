-- How often records were rejected, and why. Never holds anything that was sent: `field` is one of our own names.
-- There is one row for each reason, so there is nothing to clean up.
create table ingestion_rejections (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  source text not null check (source in ('logs', 'metrics', 'deployments')),
  reason text not null check (reason ~ '^[a-z_]{1,40}$'),
  field text check (field ~ '^[A-Za-z]{1,20}$'),
  count bigint not null check (count > 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (organization_id, service_id, environment_id, source, reason),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
alter table ingestion_rejections enable row level security;
alter table ingestion_rejections force row level security;
create policy tenant_isolation on ingestion_rejections
  using (organization_id = app.current_org_id());

grant select,
  insert (organization_id, service_id, environment_id, source, reason, field, count),
  update (count, last_seen_at)
  on ingestion_rejections to opspilot_api;

-- The different metric series that arrived on a day, to limit their number. `timestamp` is the start of that UTC day,
-- and `record_key` is a hash of the series. Kept by day and removed like the other telemetry. See 0014.
create table metric_series (
  id uuid not null default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null check (timestamp = date_trunc('day', timestamp, 'UTC')),
  record_key bytea not null check (octet_length(record_key) = 32),
  constraint metric_series_key primary key (id, timestamp),
  constraint metric_series_once unique (organization_id, service_id, environment_id, timestamp, record_key),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
) partition by range (timestamp);
alter table metric_series enable row level security;
alter table metric_series force row level security;
create policy tenant_isolation on metric_series
  using (organization_id = app.current_org_id());

grant select,
  insert (organization_id, service_id, environment_id, timestamp, record_key)
  on metric_series to opspilot_api;

select app.create_telemetry_days();
