-- Who changed what. Entries are only ever added: no app role may change or delete one.
create table audit_events (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  actor_type text not null check (actor_type in ('user', 'operator', 'system')),
  -- No foreign key: an entry must outlive the account.
  actor_id uuid,
  action text not null check (action ~ '^[a-z_]+\.[a-z_]+$'),
  target_id uuid not null,
  incident_id uuid,
  details jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now(),
  check ((actor_type = 'user') = (actor_id is not null)),
  foreign key (organization_id, incident_id) references incidents (organization_id, id)
);
create index on audit_events (organization_id, id);
create index on audit_events (organization_id, incident_id, id);
create index on audit_events (organization_id, actor_id);
alter table audit_events enable row level security;
alter table audit_events force row level security;
create policy tenant_isolation on audit_events
  using (organization_id = app.current_org_id());

-- Each app writes only its own kind of entry. The operator command and the functions below run as the owner, whom
-- these do not limit.
create policy user_required on audit_events as restrictive for insert to opspilot_api
  with check (actor_type = 'user');
create policy system_required on audit_events as restrictive for insert to opspilot_worker
  with check (actor_type = 'system');

-- Without `id` and `created_at`, so that an app cannot choose an entry's place in the log.
grant select, insert (organization_id, actor_type, actor_id, action, target_id, incident_id, details)
  on audit_events to opspilot_api;
grant insert (organization_id, actor_type, actor_id, action, target_id, incident_id, details)
  on audit_events to opspilot_worker;

-- Names the people in the log, also those who have left. Only accounts with an entry in the current organization,
-- because the owner sees every account.
create function app.find_actors(user_ids uuid[]) returns table (id uuid, name text, email text)
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select u.id, u.name, u.email from identity.users u
    where u.id = any (find_actors.user_ids) and exists (
      select from public.audit_events a where a.organization_id = app.current_org_id() and a.actor_id = u.id
    );
  end;
revoke execute on function app.find_actors(uuid[]) from public;
grant execute on function app.find_actors(uuid[]) to opspilot_api;

-- As in 0007_invites.sql, and now with an entry in the log.
create or replace function identity.join_by_invite(invite public.invites, user_id uuid) returns boolean
  language plpgsql volatile set search_path = pg_catalog, pg_temp
  as $$
  begin
    insert into public.organization_members (organization_id, user_id, role)
    values (invite.organization_id, join_by_invite.user_id, invite.role)
    on conflict do nothing;
    if not found then return false; end if;
    update public.invites i set accepted_at = now() where i.id = invite.id;
    insert into public.audit_events (organization_id, actor_type, actor_id, action, target_id, details)
    values (invite.organization_id, 'user', join_by_invite.user_id, 'invite.accepted', invite.id,
      jsonb_build_object('role', invite.role, 'email', invite.email));
    return true;
  end $$;

-- As in 0008_password_resets.sql, and now with an entry in the log. An operator's link gets none, because it belongs
-- to an account and not to an organization.
create or replace function app.use_password_reset(token_hash bytea, password_hash text) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    reset identity.password_resets;
    account_email text;
    member_id uuid;
  begin
    -- Not locked: two links of one user would each hold their own and wait for the other's below.
    select r.* into reset from identity.password_resets r where r.token_hash = use_password_reset.token_hash;
    if not found then return false; end if;

    -- The same order as when an invite is accepted: the admin's membership, then the account. The admin keeps their
    -- rights until this ends. An operator's link has no admin.
    if reset.organization_id is not null then
      perform set_config('app.org_id', reset.organization_id::text, true);
      perform from public.organization_members m
      where m.organization_id = reset.organization_id and m.user_id = reset.issued_by
      for share;
    end if;
    -- From here on, the user cannot join an organization, sign in or use another link.
    select u.email into account_email from identity.users u where u.id = reset.user_id for no key update;
    -- Read before the check, because an admin can remove the user right after it. The check fails without a membership.
    select m.id into member_id from public.organization_members m
    where m.organization_id = reset.organization_id and m.user_id = reset.user_id;

    -- Checked in a new statement, which sees everything that happened while the ones above waited.
    if not app.check_password_reset(use_password_reset.token_hash) then return false; end if;

    update identity.users u set password_hash = use_password_reset.password_hash where u.id = reset.user_id;
    -- A link issued while this one is being used can stay open, exactly like one issued just after.
    update identity.password_resets r set used_at = now() where r.user_id = reset.user_id and r.used_at is null;
    delete from identity.login_attempts a where a.email_hash = identity.email_hash(account_email);
    if reset.organization_id is not null then
      insert into public.audit_events (organization_id, actor_type, actor_id, action, target_id, details)
      values (reset.organization_id, 'user', reset.user_id, 'password_reset.used', member_id,
        jsonb_build_object('email', account_email));
    end if;
    -- Last, and in its own statement, so that it finds a session made by a login that held the account until now.
    delete from identity.sessions s where s.user_id = reset.user_id;
    return true;
  end $$;
