-- Links that set a new password. They belong to an account, which can be in several organizations.
create table identity.password_resets (
  id uuid primary key default uuidv7(),
  user_id uuid not null references identity.users (id),
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  -- The admin who made the link, and where. Both are null for the operator. Never set to null when an account or
  -- organization goes, because that would lift the check on the admin's rights.
  organization_id uuid references organizations (id),
  issued_by uuid references identity.users (id),
  expires_at timestamptz not null default now() + interval '24 hours',
  used_at timestamptz,
  created_at timestamptz not null default now(),
  check ((organization_id is null) = (issued_by is null))
);
create index on identity.password_resets (user_id);
alter table identity.password_resets enable row level security;
alter table identity.password_resets force row level security;
create policy reset_access on identity.password_resets to opspilot_migrator using (true);

-- Lets the owner change an account, but only its password: a policy cannot limit the columns, so the grant does.
-- Locking an account still works, because it needs the right to update any one column.
-- This policy also covers what `account_locking` was for.
drop policy account_locking on identity.users;
create policy password_change on identity.users for update to opspilot_migrator using (true) with check (true);
revoke update on identity.users from opspilot_migrator;
grant update (password_hash) on identity.users to opspilot_migrator;

-- Whether an admin of this organization may reset this user. In another organization too, the new password would
-- open that one as well.
create function identity.belongs_only_to(user_id uuid, organization_id uuid) returns boolean
  language sql stable
  return exists (
    select from public.organization_members m
    where m.user_id = belongs_only_to.user_id and m.organization_id = belongs_only_to.organization_id
  ) and not exists (
    select from public.organization_members m
    where m.user_id = belongs_only_to.user_id and m.organization_id <> belongs_only_to.organization_id
  );
revoke execute on function identity.belongs_only_to(uuid, uuid) from public;

-- The only place that decides whether a link works. The admin who made it must still be one.
create function identity.password_reset_is_usable(reset identity.password_resets) returns boolean
  language sql stable
  return reset.used_at is null and reset.expires_at > now()
    and (reset.organization_id is null or (
      exists (
        select from public.organization_members m
        where m.organization_id = reset.organization_id and m.user_id = reset.issued_by and m.role = 'admin'
      )
      and identity.belongs_only_to(reset.user_id, reset.organization_id)
    ));
revoke execute on function identity.password_reset_is_usable(identity.password_resets) from public;

-- For an admin of the current organization. The result is 'ok', with the time the link expires, or an error code.
-- The operator command does not use this: it adds its links to the table itself.
create function app.issue_password_reset(member_id uuid, issued_by uuid, token_hash bytea)
  returns table (result text, expires_at timestamptz)
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    member public.organization_members;
  begin
    -- The owner sees every organization's members, so the filter here is what limits this to the current one.
    select m.* into member from public.organization_members m
    where m.id = issue_password_reset.member_id and m.organization_id = app.current_org_id();
    if not found then
      return query select 'not_found', null::timestamptz;
    elsif not identity.belongs_only_to(member.user_id, member.organization_id) then
      return query select 'operator_reset_required', null::timestamptz;
    else
      return query
        insert into identity.password_resets as r (user_id, token_hash, organization_id, issued_by)
        values (member.user_id, issue_password_reset.token_hash, member.organization_id,
          issue_password_reset.issued_by)
        returning 'ok', r.expires_at;
    end if;
  end $$;
revoke execute on function app.issue_password_reset(uuid, uuid, bytea) from public;
grant execute on function app.issue_password_reset(uuid, uuid, bytea) to opspilot_api;

create function app.check_password_reset(token_hash bytea) returns boolean
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select exists (
      select from identity.password_resets r
      where r.token_hash = check_password_reset.token_hash and identity.password_reset_is_usable(r)
    );
  end;
revoke execute on function app.check_password_reset(bytea) from public;
grant execute on function app.check_password_reset(bytea) to opspilot_api;

-- Returns false, and changes nothing, if the link does not work. Makes the link's organization the current one until
-- the transaction ends, so call this as a statement of its own.
create function app.use_password_reset(token_hash bytea, password_hash text) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    reset identity.password_resets;
    account_email text;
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

    -- Checked in a new statement, which sees everything that happened while the ones above waited.
    if not app.check_password_reset(use_password_reset.token_hash) then return false; end if;

    update identity.users u set password_hash = use_password_reset.password_hash where u.id = reset.user_id;
    -- A link issued while this one is being used can stay open, exactly like one issued just after.
    update identity.password_resets r set used_at = now() where r.user_id = reset.user_id and r.used_at is null;
    delete from identity.login_attempts a where a.email_hash = identity.email_hash(account_email);
    -- Last, and in its own statement, so that it finds a session made by a login that held the account until now.
    delete from identity.sessions s where s.user_id = reset.user_id;
    return true;
  end $$;
revoke execute on function app.use_password_reset(bytea, text) from public;
grant execute on function app.use_password_reset(bytea, text) to opspilot_api;
