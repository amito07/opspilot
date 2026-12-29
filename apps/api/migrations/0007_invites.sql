-- Lets the API compare and store emails by the one rule. It uses no data. Grants on the schema stay as they are,
-- so the API can reach it only through the wrapper and the check below.
grant execute on function identity.normal_email(text) to opspilot_api;
create function app.normal_email(email text) returns text
  language sql immutable strict parallel safe
  return identity.normal_email(email);
revoke execute on function app.normal_email(text) from public;
grant execute on function app.normal_email(text) to opspilot_api;

create table invites (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  -- The same rule as for accounts, so that every invite can become one.
  email text not null
    check (email = identity.normal_email(email) and length(email) <= 254 and email like '%_@_%'
      and email collate pg_catalog.pg_c_utf8 !~ '[[:space:]]'),
  role text not null check (role in ('viewer', 'engineer', 'admin')),
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  -- Null means the operator. Never set to null when an account goes, because that would lift the check on its rights.
  created_by uuid references identity.users (id),
  expires_at timestamptz not null default now() + interval '72 hours',
  accepted_at timestamptz,
  replaced_at timestamptz,
  created_at timestamptz not null default now(),
  check (accepted_at is null or replaced_at is null)
);
-- One open invite per email. It counts as open after it expires too, until a new one replaces it.
create unique index on invites (organization_id, email) where accepted_at is null and replaced_at is null;
alter table invites enable row level security;
alter table invites force row level security;
create policy tenant_isolation on invites
  using (organization_id = app.current_org_id());
-- Only the operator command, which connects as the owner, makes invites without a creator.
create policy creator_required on invites as restrictive for insert to opspilot_api
  with check (created_by is not null);

-- Without `token_hash` for reading, and without the times that decide whether an invite works for writing.
grant select (id, organization_id, email, role, created_by, expires_at, accepted_at, replaced_at, created_at),
  insert (organization_id, email, role, token_hash, created_by),
  update (replaced_at)
  on invites to opspilot_api;

-- Only for the owner, which the functions below run as. A link is looked up before its organization is known.
-- Writes are still limited by tenant_isolation.
create policy invite_lookup on invites for select to opspilot_migrator using (true);
create policy account_creation on identity.users for insert to opspilot_migrator with check (true);

-- The only place that decides whether an invite works. The admin who made it must still be one.
create function identity.invite_is_usable(invite public.invites) returns boolean
  language sql stable
  return invite.accepted_at is null and invite.replaced_at is null and invite.expires_at > now()
    and (invite.created_by is null or exists (
      select from public.organization_members m
      where m.organization_id = invite.organization_id and m.user_id = invite.created_by and m.role = 'admin'
    ));
revoke execute on function identity.invite_is_usable(public.invites) from public;

create function app.find_invite(token_hash bytea) returns table (email text, has_account boolean)
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select i.email, exists (select from identity.users u where u.email = i.email)
    from public.invites i
    where i.token_hash = find_invite.token_hash and identity.invite_is_usable(i);
  end;
revoke execute on function app.find_invite(bytea) from public;
grant execute on function app.find_invite(bytea) to opspilot_api;

-- The first step of an acceptance. Returns the invite, locked, or null if it does not work. Also makes its
-- organization the current one until the transaction ends, so call an acceptance as a statement of its own.
create function identity.lock_invite(token_hash bytea) returns public.invites
  language plpgsql volatile set search_path = pg_catalog, pg_temp
  as $$
  declare
    invite public.invites;
  begin
    perform set_config('app.org_id', i.organization_id::text, true)
    from public.invites i where i.token_hash = lock_invite.token_hash;
    select i.* into invite from public.invites i where i.token_hash = lock_invite.token_hash for update;
    if not found then return null; end if;

    -- The creator keeps their rights until this acceptance ends. Nothing here waits for a lock on the organization,
    -- which a change to a member and a new invite both take first, so none of them can form a deadlock.
    perform from public.organization_members m
    where m.organization_id = invite.organization_id and m.user_id = invite.created_by
    for share;
    -- Checked in a new statement, which sees everything that happened while the ones above waited.
    if not identity.invite_is_usable(invite) then return null; end if;
    return invite;
  end $$;
revoke execute on function identity.lock_invite(bytea) from public;

-- The last step. Returns false, and changes nothing, if the user is a member already.
create function identity.join_by_invite(invite public.invites, user_id uuid) returns boolean
  language plpgsql volatile set search_path = pg_catalog, pg_temp
  as $$
  begin
    insert into public.organization_members (organization_id, user_id, role)
    values (invite.organization_id, join_by_invite.user_id, invite.role)
    on conflict do nothing;
    if not found then return false; end if;
    update public.invites i set accepted_at = now() where i.id = invite.id;
    return true;
  end $$;
revoke execute on function identity.join_by_invite(public.invites, uuid) from public;

-- Both functions return 'ok' or the error code for the client, and then they have changed nothing. They lock the
-- invite, then its creator's membership, then the account.
create function app.accept_invite_as_new_user(token_hash bytea, name text, password_hash text, session_hash bytea)
  returns text
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    invite public.invites := identity.lock_invite(token_hash);
    new_user_id uuid;
  begin
    if invite.id is null then return 'invalid_link'; end if;

    -- Another invite can create this account at the same moment. This waits for it, and then finds the conflict.
    insert into identity.users as u (email, name, password_hash)
    values (invite.email, accept_invite_as_new_user.name, accept_invite_as_new_user.password_hash)
    on conflict do nothing
    returning u.id into new_user_id;
    if new_user_id is null then return 'sign_in_required'; end if;

    perform identity.join_by_invite(invite, new_user_id);
    insert into identity.sessions (user_id, token_hash, active_organization_id)
    values (new_user_id, accept_invite_as_new_user.session_hash, invite.organization_id);
    return 'ok';
  end $$;
revoke execute on function app.accept_invite_as_new_user(bytea, text, text, bytea) from public;
grant execute on function app.accept_invite_as_new_user(bytea, text, text, bytea) to opspilot_api;

create function app.accept_invite_as_user(token_hash bytea, session_hash bytea) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    invite public.invites := identity.lock_invite(token_hash);
    invited_user_id uuid;
    session_user_id uuid;
  begin
    if invite.id is null then return 'invalid_link'; end if;

    -- A password reset takes this lock too. It depends on the user's organizations and ends the sessions, so
    -- both are read only after it. A lock that a foreign key check can pass, because the id never changes.
    select u.id into invited_user_id from identity.users u where u.email = invite.email for no key update;

    select s.user_id into session_user_id from identity.sessions s
    where s.token_hash = accept_invite_as_user.session_hash
      and identity.session_is_live(s.created_at, s.last_used_at);
    if session_user_id is null then return 'sign_in_required'; end if;
    if session_user_id is distinct from invited_user_id then return 'wrong_account'; end if;

    if not identity.join_by_invite(invite, invited_user_id) then return 'already_member'; end if;
    update identity.sessions s set active_organization_id = invite.organization_id
    where s.token_hash = accept_invite_as_user.session_hash;
    return 'ok';
  end $$;
revoke execute on function app.accept_invite_as_user(bytea, bytea) from public;
grant execute on function app.accept_invite_as_user(bytea, bytea) to opspilot_api;
