create table services (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, name)
);
alter table services enable row level security;
alter table services force row level security;
create policy tenant_isolation on services
  using (organization_id = app.current_org_id());

grant select, insert, update (name, updated_at) on services to opspilot_api;
grant select on services to opspilot_worker;

create table service_environments (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, service_id, name),
  foreign key (organization_id, service_id) references services (organization_id, id)
);
alter table service_environments enable row level security;
alter table service_environments force row level security;
create policy tenant_isolation on service_environments
  using (organization_id = app.current_org_id());

grant select, insert on service_environments to opspilot_api;
grant select on service_environments to opspilot_worker;
