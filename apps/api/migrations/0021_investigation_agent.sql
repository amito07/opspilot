-- Which services a service calls, as an admin declares it. An investigation of one may read the other, in both directions.
-- The API refuses a service that depends on itself. Such a row would do no harm.
create table service_dependencies (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  depends_on_id uuid not null,
  created_at timestamptz not null default now(),
  unique (organization_id, service_id, depends_on_id),
  foreign key (organization_id, service_id) references services (organization_id, id),
  foreign key (organization_id, depends_on_id) references services (organization_id, id)
);
create index on service_dependencies (organization_id, depends_on_id);
alter table service_dependencies enable row level security;
alter table service_dependencies force row level security;
create policy tenant_isolation on service_dependencies
  using (organization_id = app.current_org_id());

grant select, insert (organization_id, service_id, depends_on_id), delete on service_dependencies to opspilot_api;
grant select on service_dependencies to opspilot_worker;

-- A follow-up looks at the same incident again, and a person can say what it should look at.
alter table investigations
  add column parent_investigation_id uuid,
  add column note text check (length(note) between 1 and 500),
  add check (note is null or parent_investigation_id is not null),
  add unique (organization_id, incident_id, id),
  add foreign key (organization_id, incident_id, parent_investigation_id)
    references investigations (organization_id, incident_id, id);
grant insert (parent_investigation_id, note) on investigations to opspilot_api;
-- What people decided about the hypotheses of the earlier investigation, without their notes.
grant select (id, organization_id, hypothesis_id, decision) on hypothesis_reviews to opspilot_worker;

alter table investigation_evidence
  drop constraint investigation_evidence_source_check,
  add constraint investigation_evidence_source_check check (source in ('logs', 'metrics', 'deployments'));

-- What an investigation did, saved while it runs. It holds no telemetry and nothing that the model wrote.
create table investigation_steps (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  -- One for each time that a worker took the job. An attempt can have several, because giving a job back costs none.
  run_id uuid not null,
  attempt int not null check (attempt > 0),
  position int not null check (position > 0),
  kind text not null check (kind in ('first_look', 'plan', 'tool', 'hypotheses', 'challenge', 'report')),
  tool text,
  service text,
  status text not null check (status in ('succeeded', 'failed', 'skipped')),
  evidence_count int check (evidence_count >= 0),
  started_at timestamptz not null,
  finished_at timestamptz not null default now(),
  unique (organization_id, investigation_id, run_id, position),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
alter table investigation_steps enable row level security;
alter table investigation_steps force row level security;
create policy tenant_isolation on investigation_steps
  using (organization_id = app.current_org_id());

grant select, insert on investigation_steps to opspilot_worker;
grant select on investigation_steps to opspilot_api;

-- What the calls of the model cost, without what was asked or answered.
create table llm_calls (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  attempt int not null check (attempt > 0),
  purpose text not null check (purpose in ('plan', 'hypotheses', 'challenge', 'repair')),
  -- Null for the fake model.
  model text,
  input_tokens int,
  output_tokens int,
  duration_ms int not null check (duration_ms >= 0),
  -- 'ok' or an error code.
  outcome text not null,
  created_at timestamptz not null default now(),
  foreign key (organization_id, investigation_id) references investigations (organization_id, id)
);
create index on llm_calls (organization_id, investigation_id);
alter table llm_calls enable row level security;
alter table llm_calls force row level security;
create policy tenant_isolation on llm_calls
  using (organization_id = app.current_org_id());

grant insert on llm_calls to opspilot_worker;
