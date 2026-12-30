-- Admins manage credentials through the API. It may not read `secret_hash`, so it can write a hash but never
-- hand one out, and of a stored credential it may only change whether it is revoked.
grant select (id, organization_id, service_id, environment_id, key_id, capabilities, created_at, expires_at,
    revoked_at),
  insert (organization_id, service_id, environment_id, key_id, secret_hash, capabilities, expires_at),
  update (revoked_at)
  on integration_credentials to opspilot_api;
