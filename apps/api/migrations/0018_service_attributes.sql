-- Names of attributes that an admin lets this service send, in addition to the fixed list in the API. The API also
-- checks them against its list of forbidden names, each time it uses them.
alter table services
  add column attributes text[] not null default '{}'
    check (cardinality(attributes) <= 20 and array_position(attributes, null) is null);
grant update (attributes) on services to opspilot_api;
