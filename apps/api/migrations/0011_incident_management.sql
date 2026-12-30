-- Incidents count up from 1 in each organization. Existing ones are numbered by age.
alter table incidents add column number integer;
alter table incidents no force row level security;
update incidents i set number = numbered.number
from (
  select id, row_number() over (partition by organization_id order by created_at, id) as number from incidents
) numbered
where numbered.id = i.id;
alter table incidents force row level security;
alter table incidents
  alter column number set not null,
  add check (number > 0),
  add unique (organization_id, number);

-- Without `id`, `status` and `created_at`, so that a new incident is always open and takes its place in the list.
grant select,
  insert (organization_id, number, service_id, environment_id, title, severity, window_start, window_end),
  update (title, severity, status)
  on incidents to opspilot_api;

-- Only ever added, like the audit entry that each comment has.
create table incident_comments (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  incident_id uuid not null,
  -- No foreign key: a comment must outlive the account.
  author_id uuid not null,
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  foreign key (organization_id, incident_id) references incidents (organization_id, id)
);
create index on incident_comments (organization_id, incident_id, id);
alter table incident_comments enable row level security;
alter table incident_comments force row level security;
create policy tenant_isolation on incident_comments
  using (organization_id = app.current_org_id());

grant select, insert (organization_id, incident_id, author_id, body) on incident_comments to opspilot_api;
