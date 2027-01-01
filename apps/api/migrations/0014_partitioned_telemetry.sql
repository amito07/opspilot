-- Telemetry is kept by UTC day, so that removing an old day is one `drop table` instead of a slow delete.
-- The days live in a schema of their own. App roles cannot use it, and reach the rows only through the tables in
-- `public`.
create schema telemetry;

-- The worker's and the API's rights, policies and checks are those of 0004. New are the key with the timestamp, which
-- partitioning needs, and `record_key`, which recognizes a record that is sent again. A row without one is unique.
alter table application_logs rename to old_application_logs;
alter table metric_samples rename to old_metric_samples;

create table application_logs (
  id uuid not null default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  record_key bytea not null default uuid_send(gen_random_uuid()) check (octet_length(record_key) between 16 and 32),
  severity text not null check (severity in ('TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  message text not null,
  trace_id text,
  span_id text,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  constraint application_logs_key primary key (id, timestamp),
  -- Also serves the queries for one environment and period.
  constraint application_logs_once unique (organization_id, service_id, environment_id, timestamp, record_key),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
) partition by range (timestamp);

create table metric_samples (
  id uuid not null default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  record_key bytea not null default uuid_send(gen_random_uuid()) check (octet_length(record_key) between 16 and 32),
  name text not null,
  type text not null check (type in ('gauge', 'delta')),
  value double precision not null,
  unit text,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  constraint metric_samples_key primary key (id, timestamp),
  constraint metric_samples_once unique (organization_id, service_id, environment_id, timestamp, record_key),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
) partition by range (timestamp);

-- How long telemetry is kept. Database setup replaces this function with the configured number. An app role can
-- neither change it nor pass another number to the functions below.
create function telemetry.retention_days() returns integer
  language sql stable return 14;
revoke execute on function telemetry.retention_days() from public;

-- Creates this day for every partitioned table that lacks it, and returns how many it created.
-- The tables come in descending order of their names, here and below. Ingestion locks them in that order too, so
-- that neither waits for the other.
create function telemetry.create_day(day date) returns integer
  language plpgsql security definer set search_path = pg_catalog, pg_temp set timezone = 'UTC'
as $$
declare
  parent text;
  part text;
  created integer := 0;
begin
  for parent in
    select c.relname from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'p'
    order by c.relname desc
  loop
    part := parent || to_char(day, '"_"YYYYMMDD');
    continue when to_regclass(format('telemetry.%I', part)) is not null;
    execute format('create table telemetry.%I partition of public.%I for values from (%L) to (%L)',
      part, parent, day::timestamptz, (day + 1)::timestamptz);
    -- Nobody but the owner can use it directly. This holds even if that changes by mistake.
    execute format('alter table telemetry.%I enable row level security', part);
    execute format('alter table telemetry.%I force row level security', part);
    execute format('create policy tenant_isolation on telemetry.%I using (organization_id = app.current_org_id())', part);
    created := created + 1;
  end loop;
  return created;
end
$$;
revoke execute on function telemetry.create_day(date) from public;

-- The API calls the next two at its start and every hour. They take no argument, so a caller can decide nothing.
-- They are two, because a removal that cannot get its lock must not undo new days. Waiting for a lock also makes
-- later requests wait, so they give up soon.

-- From yesterday, because records may be a day old, to 7 days ahead. Returns how many partitions it created.
create function app.create_telemetry_days() returns integer
  language plpgsql security definer
  set search_path = pg_catalog, pg_temp set timezone = 'UTC' set lock_timeout = '2s'
as $$
begin
  if not pg_try_advisory_xact_lock(7301002) then return 0; end if;
  return (select sum(telemetry.create_day(current_date + ahead)) from generate_series(-1, 7) ahead);
end
$$;
revoke execute on function app.create_telemetry_days() from public;
grant execute on function app.create_telemetry_days() to opspilot_api;

-- Removes every day that ended at least as long ago as telemetry is kept. Returns how many partitions it removed.
create function app.drop_expired_telemetry() returns integer
  language plpgsql security definer
  set search_path = pg_catalog, pg_temp set timezone = 'UTC' set lock_timeout = '2s'
as $$
declare
  part text;
  dropped integer := 0;
begin
  if not pg_try_advisory_xact_lock(7301002) then return 0; end if;
  for part in
    select c.relname
    from pg_inherits i
    join pg_class c on c.oid = i.inhrelid
    join pg_class parent on parent.oid = i.inhparent
    where c.relnamespace = 'telemetry'::regnamespace and c.relkind = 'r'
      and (to_date(right(c.relname, 8), 'YYYYMMDD') + 1)::timestamptz
        <= now() - make_interval(days => telemetry.retention_days())
    order by parent.relname desc, c.relname
  loop
    execute format('drop table telemetry.%I', part);
    dropped := dropped + 1;
  end loop;
  return dropped;
end
$$;
revoke execute on function app.drop_expired_telemetry() from public;
grant execute on function app.drop_expired_telemetry() to opspilot_api;

-- Move the rows that are already there. Forced row-level security would hide them from this migration.
alter table old_application_logs no force row level security;
alter table old_metric_samples no force row level security;

select telemetry.create_day(day) from (
  select (timestamp at time zone 'UTC')::date as day from old_application_logs
  union
  select (timestamp at time zone 'UTC')::date from old_metric_samples
) days;
select app.create_telemetry_days();

insert into application_logs (id, organization_id, service_id, environment_id, timestamp, severity, message, trace_id,
    span_id, attributes, received_at)
  select id, organization_id, service_id, environment_id, timestamp, severity, message, trace_id, span_id, attributes,
    received_at
  from old_application_logs;
insert into metric_samples (id, organization_id, service_id, environment_id, timestamp, name, type, value, unit,
    attributes, received_at)
  select id, organization_id, service_id, environment_id, timestamp, name, type, value, unit, attributes, received_at
  from old_metric_samples;

do $$
begin
  if (select count(*) from application_logs) <> (select count(*) from old_application_logs)
    or (select count(*) from metric_samples) <> (select count(*) from old_metric_samples) then
    raise exception 'Not every telemetry row was moved';
  end if;
end
$$;

drop table old_application_logs;
drop table old_metric_samples;

alter table application_logs enable row level security;
alter table application_logs force row level security;
create policy tenant_isolation on application_logs
  using (organization_id = app.current_org_id());
grant insert on application_logs to opspilot_api;
grant select on application_logs to opspilot_worker;

alter table metric_samples enable row level security;
alter table metric_samples force row level security;
create policy tenant_isolation on metric_samples
  using (organization_id = app.current_org_id());
grant insert on metric_samples to opspilot_api;
grant select on metric_samples to opspilot_worker;
