-- The key that a client sends to start an investigation, so that a repeated request starts no second one. Null for the
-- operator command, and nulls do not collide.
alter table investigations
  add column idempotency_key text check (idempotency_key ~ '^[!-~]{1,200}$'),
  add unique (organization_id, idempotency_key);
-- For the investigations of one incident, the newest first.
create index on investigations (organization_id, incident_id, id);

-- What people think of a hypothesis. Only ever added, and the newest one counts.
create table hypothesis_reviews (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  investigation_id uuid not null,
  hypothesis_id uuid not null,
  -- No foreign key: a review must outlive the account.
  reviewer_id uuid not null,
  decision text not null check (decision in ('accepted', 'rejected', 'confirmed')),
  note text check (length(note) between 1 and 2000),
  created_at timestamptz not null default now(),
  foreign key (organization_id, investigation_id, hypothesis_id)
    references investigation_hypotheses (organization_id, investigation_id, id)
);
create index on hypothesis_reviews (organization_id, investigation_id, id);
alter table hypothesis_reviews enable row level security;
alter table hypothesis_reviews force row level security;
create policy tenant_isolation on hypothesis_reviews
  using (organization_id = app.current_org_id());

-- Without `id` and `created_at`, so that an app cannot choose a review's place in the list.
grant select, insert (organization_id, investigation_id, hypothesis_id, reviewer_id, decision, note)
  on hypothesis_reviews to opspilot_api;

-- Without `status`, so that what the API starts is always queued. Only the worker writes the results.
grant select, insert (organization_id, incident_id, idempotency_key) on investigations to opspilot_api;
grant insert (organization_id, investigation_id) on jobs to opspilot_api;
grant select on investigation_evidence, investigation_hypotheses, hypothesis_evidence, investigation_reports
  to opspilot_api;
