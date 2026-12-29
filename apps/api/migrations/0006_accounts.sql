-- Accounts belong to people, not to one organization. App roles get nothing in this schema, not even
-- `usage`. The API reaches it only through the functions below.
create schema identity;

-- The only rule for comparing emails. The collation is fixed, so the result does not depend on the server.
create function identity.normal_email(email text) returns text
  language sql immutable strict parallel safe
  return lower(btrim(email, E' \t\r\n') collate pg_catalog.pg_c_utf8);
revoke execute on function identity.normal_email(text) from public;

create function identity.email_hash(email text) returns bytea
  language sql immutable strict parallel safe
  return sha256(convert_to(identity.normal_email(email), 'UTF8'));
revoke execute on function identity.email_hash(text) from public;

create table identity.users (
  id uuid primary key default uuidv7(),
  email text not null unique
    check (email = identity.normal_email(email) and length(email) <= 254 and email like '%_@_%'
      -- Every kind of space, because a second account could look the same. The API also refuses invisible characters.
      and email collate pg_catalog.pg_c_utf8 !~ '[[:space:]]'),
  name text not null check (length(name) <= 80 and trim(name) <> ''),
  password_hash text not null check (password_hash <> ''),
  created_at timestamptz not null default now()
);
alter table identity.users enable row level security;
alter table identity.users force row level security;

create table identity.sessions (
  id uuid primary key default uuidv7(),
  user_id uuid not null references identity.users (id),
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  -- Only a choice, not a permission: every use looks up the membership.
  active_organization_id uuid references organizations (id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);
create index on identity.sessions (user_id);
alter table identity.sessions enable row level security;
alter table identity.sessions force row level security;

-- Holds a hash, because people also type emails that have no account, or a password by mistake.
create table identity.login_attempts (
  email_hash bytea primary key check (octet_length(email_hash) = 32),
  count integer not null check (count > 0),
  window_start timestamptz not null
);
create index on identity.login_attempts (window_start);
alter table identity.login_attempts enable row level security;
alter table identity.login_attempts force row level security;

create table organization_members (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  user_id uuid not null references identity.users (id),
  role text not null check (role in ('viewer', 'engineer', 'admin')),
  created_at timestamptz not null default now(),
  unique (organization_id, user_id)
);
create index on organization_members (user_id);
alter table organization_members enable row level security;
alter table organization_members force row level security;
create policy tenant_isolation on organization_members
  using (organization_id = app.current_org_id());

grant select, update (role), delete on organization_members to opspilot_api;

-- The policies below are only for the owner, which the functions run as. App roles cannot use them.
create policy account_lookup on identity.users for select to opspilot_migrator using (true);
-- Allows locking an account, which needs an update policy, but refuses every change.
create policy account_locking on identity.users for update to opspilot_migrator using (true) with check (false);
create policy session_access on identity.sessions to opspilot_migrator using (true);
create policy attempt_access on identity.login_attempts to opspilot_migrator using (true);

-- A session looks up its user's organizations before one is chosen. The operator command connects as the owner
-- too, so its queries on these two tables must filter by organization themselves. Writes are still limited by
-- tenant_isolation: a function that writes here must first set app.org_id.
create policy organization_lookup on organizations for select to opspilot_migrator using (true);
create policy member_lookup on organization_members for select to opspilot_migrator using (true);

-- The only place with the expiry limits. In hours, because a day can last 23 or 25 hours in some time zones.
create function identity.session_is_live(created_at timestamptz, last_used_at timestamptz) returns boolean
  language sql stable parallel safe
  return created_at > now() - interval '168 hours' and last_used_at > now() - interval '12 hours';
revoke execute on function identity.session_is_live(timestamptz, timestamptz) from public;

-- Returns the seconds to wait, or 0 if this attempt is allowed: 10 per email in 15 minutes.
create function app.count_login_attempt(email text) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    window_length constant interval := interval '15 minutes';
    attempt identity.login_attempts;
  begin
    -- One statement, so parallel attempts are counted one after the other. The count stops at 11, and a refused
    -- attempt does not extend the window.
    insert into identity.login_attempts as a (email_hash, count, window_start)
    values (identity.email_hash(email), 1, now())
    on conflict (email_hash) do update set
      count = case when a.window_start <= now() - window_length then 1 else least(a.count + 1, 11) end,
      window_start = case when a.window_start <= now() - window_length then now() else a.window_start end
    returning a.* into attempt;

    -- After the count, so this call never waits for a lock while it holds others. That rules out a deadlock.
    -- Limited, so that no login has to remove a large backlog.
    with expired as materialized (
      select a.email_hash from identity.login_attempts a where a.window_start <= now() - window_length
      limit 100 for update skip locked
    )
    delete from identity.login_attempts a using expired where a.email_hash = expired.email_hash;

    if attempt.count <= 10 then return 0; end if;
    return greatest(1, ceil(extract(epoch from attempt.window_start + window_length - now())))::integer;
  end $$;
revoke execute on function app.count_login_attempt(text) from public;
grant execute on function app.count_login_attempt(text) to opspilot_api;

create function app.find_login(email text) returns table (user_id uuid, password_hash text)
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select u.id, u.password_hash from identity.users u
    where u.email = identity.normal_email(find_login.email);
  end;
revoke execute on function app.find_login(text) from public;
grant execute on function app.find_login(text) to opspilot_api;

-- Takes the password hash that the caller checked, because the password can change during that check.
create function app.create_session(user_id uuid, password_hash text, token_hash bytea) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    account_email text;
  begin
    -- Locked, so a password change happens either before this, which is noticed here, or after the session
    -- exists, and then the change can end it. The lock allows parallel logins.
    select u.email into account_email from identity.users u
    where u.id = create_session.user_id and u.password_hash = create_session.password_hash
    for share;
    if not found then return false; end if;

    delete from identity.login_attempts a where a.email_hash = identity.email_hash(account_email);

    -- Parallel logins find the same expired sessions. Skipping locked ones avoids a deadlock.
    with expired as materialized (
      select s.id from identity.sessions s
      where s.user_id = create_session.user_id and not identity.session_is_live(s.created_at, s.last_used_at)
      for update skip locked
    )
    delete from identity.sessions s using expired where s.id = expired.id;

    insert into identity.sessions (user_id, token_hash, active_organization_id)
    values (create_session.user_id, create_session.token_hash, (
      select m.organization_id from public.organization_members m where m.user_id = create_session.user_id
      order by m.created_at, m.id limit 1
    ));
    return true;
  end $$;
revoke execute on function app.create_session(uuid, text, bytea) from public;
grant execute on function app.create_session(uuid, text, bytea) to opspilot_api;

-- The organization and role come from the membership as it is now, so a change or removal applies at once.
create function app.find_session(token_hash bytea)
  returns table (user_id uuid, email text, name text, organization_id uuid, organization_name text, role text)
  language sql volatile security definer set search_path = pg_catalog, pg_temp
  begin atomic
    -- At most once a minute, so that most requests write nothing.
    update identity.sessions s set last_used_at = now()
    where s.token_hash = find_session.token_hash and identity.session_is_live(s.created_at, s.last_used_at)
      and s.last_used_at <= now() - interval '1 minute';

    select u.id, u.email, u.name, o.id, o.name, m.role
    from identity.sessions s
    join identity.users u on u.id = s.user_id
    left join public.organization_members m
      on m.user_id = s.user_id and m.organization_id = s.active_organization_id
    left join public.organizations o on o.id = m.organization_id
    where s.token_hash = find_session.token_hash and identity.session_is_live(s.created_at, s.last_used_at);
  end;
revoke execute on function app.find_session(bytea) from public;
grant execute on function app.find_session(bytea) to opspilot_api;

create function app.list_organizations(token_hash bytea) returns table (id uuid, name text, role text)
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select o.id, o.name, m.role
    from identity.sessions s
    join public.organization_members m on m.user_id = s.user_id
    join public.organizations o on o.id = m.organization_id
    where s.token_hash = list_organizations.token_hash and identity.session_is_live(s.created_at, s.last_used_at)
    order by o.name, o.id;
  end;
revoke execute on function app.list_organizations(bytea) from public;
grant execute on function app.list_organizations(bytea) to opspilot_api;

create function app.switch_organization(token_hash bytea, organization_id uuid) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  begin
    update identity.sessions s set active_organization_id = switch_organization.organization_id
    where s.token_hash = switch_organization.token_hash
      and identity.session_is_live(s.created_at, s.last_used_at)
      and exists (select from public.organization_members m
        where m.user_id = s.user_id and m.organization_id = switch_organization.organization_id);
    return found;
  end $$;
revoke execute on function app.switch_organization(bytea, uuid) from public;
grant execute on function app.switch_organization(bytea, uuid) to opspilot_api;

create function app.end_session(token_hash bytea) returns void
  language sql volatile security definer set search_path = pg_catalog, pg_temp
  begin atomic
    delete from identity.sessions s where s.token_hash = end_session.token_hash;
  end;
revoke execute on function app.end_session(bytea) from public;
grant execute on function app.end_session(bytea) to opspilot_api;

-- Needed because the API cannot read emails and names itself. The owner sees every organization's members, so
-- the filter here is what limits the result.
create function app.list_members()
  returns table (id uuid, email text, name text, role text, created_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select m.id, u.email, u.name, m.role, m.created_at
    from public.organization_members m join identity.users u on u.id = m.user_id
    where m.organization_id = app.current_org_id()
    order by u.email;
  end;
revoke execute on function app.list_members() from public;
grant execute on function app.list_members() to opspilot_api;
