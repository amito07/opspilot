create table incidents (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  title text not null check (length(title) <= 200 and trim(title) <> ''),
  severity text not null check (severity in ('sev1', 'sev2', 'sev3', 'sev4')),
  status text not null default 'open' check (status in ('open', 'investigating', 'resolved', 'closed')),
  window_start timestamptz not null,
  window_end timestamptz not null,
  created_at timestamptz not null default now(),
  check (window_end > window_start and window_end - window_start <= interval '6 hours'),
  unique (organization_id, id),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
alter table incidents enable row level security;
alter table incidents force row level security;
create policy tenant_isolation on incidents
  using (organization_id = app.current_org_id());

grant select on incidents to opspilot_worker;

create table investigations (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  incident_id uuid not null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'inconclusive', 'failed', 'cancelled')),
  error_code text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, incident_id) references incidents (organization_id, id)
);
alter table investigations enable row level security;
alter table investigations force row level security;
create policy tenant_isolation on investigations
  using (organization_id = app.current_org_id());

grant select, update (status, error_code, started_at, finished_at) on investigations to opspilot_worker;

create table investigation_evidence (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  label text not null check (label ~ '^E[1-9][0-9]*$'),
  source text not null check (source in ('logs', 'metrics')),
  summary text not null,
  excerpt text,
  query jsonb not null,
  source_ids uuid[] not null,
  -- source_ids names only a few examples.
  record_count integer not null check (record_count > 0),
  created_at timestamptz not null default now(),
  unique (organization_id, investigation_id, id),
  unique (organization_id, investigation_id, label),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
alter table investigation_evidence enable row level security;
alter table investigation_evidence force row level security;
create policy tenant_isolation on investigation_evidence
  using (organization_id = app.current_org_id());

grant select, insert on investigation_evidence to opspilot_worker;

create table investigation_hypotheses (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  position int not null check (position > 0),
  statement text not null,
  strength text not null check (strength in ('weak', 'moderate', 'strong')),
  created_at timestamptz not null default now(),
  unique (organization_id, investigation_id, id),
  unique (organization_id, investigation_id, position),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
alter table investigation_hypotheses enable row level security;
alter table investigation_hypotheses force row level security;
create policy tenant_isolation on investigation_hypotheses
  using (organization_id = app.current_org_id());

grant select, insert on investigation_hypotheses to opspilot_worker;

-- Both foreign keys include the investigation, so a hypothesis and its evidence always share one.
create table hypothesis_evidence (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  hypothesis_id uuid not null,
  evidence_id uuid not null,
  relation text not null check (relation in ('supports', 'contradicts')),
  created_at timestamptz not null default now(),
  unique (organization_id, hypothesis_id, evidence_id),
  foreign key (organization_id, investigation_id, hypothesis_id)
    references investigation_hypotheses (organization_id, investigation_id, id),
  foreign key (organization_id, investigation_id, evidence_id)
    references investigation_evidence (organization_id, investigation_id, id)
);
alter table hypothesis_evidence enable row level security;
alter table hypothesis_evidence force row level security;
create policy tenant_isolation on hypothesis_evidence
  using (organization_id = app.current_org_id());

grant select, insert on hypothesis_evidence to opspilot_worker;

create table investigation_reports (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  schema_version int not null check (schema_version > 0),
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  created_at timestamptz not null default now(),
  unique (organization_id, investigation_id),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
alter table investigation_reports enable row level security;
alter table investigation_reports force row level security;
create policy tenant_isolation on investigation_reports
  using (organization_id = app.current_org_id());

grant select, insert on investigation_reports to opspilot_worker;

create table jobs (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organization_id, investigation_id),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
create index on jobs (created_at, id) where status = 'queued';
alter table jobs enable row level security;
alter table jobs force row level security;
create policy tenant_isolation on jobs
  using (organization_id = app.current_org_id());

grant select, update (status, finished_at) on jobs to opspilot_worker;

-- A worker looks for work before it knows the organization. Only the owner, which app.claim_job runs
-- as, can look across organizations, and only in this table. App roles cannot use these policies.
-- They do not fully confine the owner, which the operator command connects as too. Postgres combines the
-- `using` of all policies, and separately their `with check`, so with an organization set the owner could
-- even move a job from one organization to another. The owner's queries on jobs must therefore filter by
-- organization themselves.
create policy job_lookup on jobs for select to opspilot_migrator using (true);
create policy job_claiming on jobs for update to opspilot_migrator
  using (status = 'queued') with check (status = 'running');

create function app.claim_job() returns table (job_id uuid, organization_id uuid, investigation_id uuid)
  language sql volatile security definer set search_path = pg_catalog, pg_temp
  begin atomic
    with next as materialized (
      select j.id from public.jobs j where j.status = 'queued'
      order by j.created_at, j.id limit 1 for update skip locked
    )
    update public.jobs j set status = 'running', started_at = now() from next
    where j.id = next.id
    returning j.id, j.organization_id, j.investigation_id;
  end;
revoke execute on function app.claim_job() from public;
grant execute on function app.claim_job() to opspilot_worker;
