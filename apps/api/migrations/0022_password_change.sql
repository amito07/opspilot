-- For a person who is signed in and has proved that they know the current password. Returns false, and changes
-- nothing, if the password was changed in the meantime. `kept_session` is the hash of the token of the only session
-- that stays.
create function app.change_password(user_id uuid, current_hash text, new_hash text, kept_session bytea) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
  as $$
  declare
    account_email text;
  begin
    -- From here on, the user cannot join an organization, sign in or use a reset link. In `app.use_password_reset`,
    -- the account is locked before the links and sessions too.
    select u.email into account_email from identity.users u
    where u.id = change_password.user_id and u.password_hash = change_password.current_hash
    for no key update;
    if not found then return false; end if;

    update identity.users u set password_hash = change_password.new_hash where u.id = change_password.user_id;
    update identity.password_resets r set used_at = now()
    where r.user_id = change_password.user_id and r.used_at is null;
    delete from identity.login_attempts a where a.email_hash = identity.email_hash(account_email);
    -- Last, and in its own statement, so that it finds a session made by a login that held the account until now.
    delete from identity.sessions s
    where s.user_id = change_password.user_id and s.token_hash <> change_password.kept_session;
    return true;
  end $$;
revoke execute on function app.change_password(uuid, text, text, bytea) from public;
grant execute on function app.change_password(uuid, text, text, bytea) to opspilot_api;
