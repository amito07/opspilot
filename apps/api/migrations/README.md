# Migrations

Plain SQL, forward-only. `pnpm stack:up` applies new files to the development database and `pnpm db:test` to the test databases. `pnpm check` checks the result.

## Files

- Name a file `NNNN_short_description.sql`, with the next free number. Files run in name order, so a new one must sort after all the others.
- Never edit, rename or delete a merged file. Databases that already applied it will not run an edit, and setup fails on them after a rename or delete. Add a new file instead.

## Adding a table

Every table needs a non-null `organization_id` and row-level security that is enabled and forced. Copy this:

```sql
create table things (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  name text not null,
  unique (organization_id, id)
);
alter table things enable row level security;
alter table things force row level security;
create policy tenant_isolation on things
  using (organization_id = app.current_org_id());

-- Grant only what each app needs.
grant select, insert, update (name) on things to opspilot_api;
grant select on things to opspilot_worker;
```

The rules are in [protection-rules.ts](../test/isolation/protection-rules.ts):

- A permissive policy's `using`, and its `with check` if it has one, must be exactly `organization_id = app.current_org_id()`. To limit access further, add an `as restrictive` policy.
- Apart from `organization_id references organizations (id)`, a foreign key must include `organization_id` on both sides, for example `foreign key (organization_id, thing_id) references things (organization_id, id)`. The parent needs `unique (organization_id, id)`.
- App roles own nothing, never get `truncate`, `references`, `trigger` or `maintain`, and cannot use views, tables outside `public`, or schemas other than `public` and `app`.
- App roles cannot run `security definer` functions. Revoke the default with `revoke execute on function ... from public`.

A reviewed exception for a policy or a function goes in `ALLOWED_EXCEPTIONS` in that file, with the reason.

## Adding a telemetry table

Telemetry tables are partitioned by UTC day, and the API creates and removes the days. Copy [0016_deployments.sql](0016_deployments.sql):

- `partition by range (timestamp)`, which makes `timestamp` part of every primary key and unique constraint
- a `record_key` that is unique together with the place and the timestamp, so that a repeated record is stored once
- the policy and grants on the table in `public`, as for any other table. `telemetry.create_day` protects the days themselves
- `select app.create_telemetry_days();` at the end, because a row for a missing day is refused

Every partitioned table in `public` is found by itself: it gets its days and loses those older than `TELEMETRY_RETENTION_DAYS`. A test that inserts rows for another day calls `telemetry.create_day` first. Ingestion must lock these tables in descending order of their names, as `create_day` does, or the two could block each other. So must whoever reads several of them in one transaction, as the AI engine does.

## Data that spans organizations

Accounts, sessions, login attempts and password resets belong to no organization. They live in the `identity` schema, and `GLOBAL_TABLES` in [protection-rules.ts](../test/isolation/protection-rules.ts) lists them. Such a table:

- may lack `organization_id`, but still has row-level security enabled and forced
- gives app roles no privilege at all, not even `usage` on its schema
- has policies only `to opspilot_migrator`, because the owner is also subject to forced row-level security
- needs no fixture

The API reaches this data only through `security definer` functions in `app`. Copy one from [0006_accounts.sql](0006_accounts.sql). Each has a fixed `search_path`, is revoked from `public`, returns only what its caller needs, and is a reviewed exception like each policy.

Three tenant tables, `organizations`, `organization_members` and `invites`, have an extra `select` policy that lets the owner read every organization. For them:

- Every query that runs as the owner must filter by organization itself. This covers `security definer` functions, migrations and the operator command.
- Writes keep the tenant policy. A function that writes to a tenant table first sets `app.org_id`, from a row it found and never from an argument it has not checked.

The owner may change only `password_hash` in `identity.users`. A migration that changes another column must grant `update` on it to `opspilot_migrator` first, and revoke it at the end.

A tenant table may point to `identity.users` with a simple foreign key.

## Adding a fixture

Add an entry for the table to [fixtures.ts](../test/isolation/fixtures.ts), after the tables it points to. The cross-tenant tests are built from it, and they expect an `id` column.

| Field | Value |
|---|---|
| `tenantColumn` | `'organization_id'` |
| `parents` | The tables its foreign keys point to, without `organizations` |
| `row` | A new valid row for the given organization, using the parent ids passed in, and `ids.user` for an account |
| `change` | New values for an update, in columns the app roles may update if there are any |
| `bulkChange` | The same, but safe to write to many rows: no unique column if another can be updated |
| `grants` | Exactly what the SQL grants each app role, listed in this order: `select`, `insert`, `update`, `delete` |
| `insertable` | Exactly the columns each app role may set in a new row, or `'all'` for a grant on the whole table |
| `updatable` | Exactly the columns each app role may update |
| `hidden` | The columns that a role with `select` still cannot read, if there are any |
| `appRow` | The row an app role inserts, if it may set fewer columns than `row` does, or other values |

## Recording a change

Every change that a person, the operator command or the worker makes in an organization leaves one entry in `audit_events`. A password reset by the operator leaves none, because it belongs to an account and not to an organization. In the API and the operator command, call `recordAudit` from [audit.ts](../src/audit/audit.ts):

- in the transaction of the change, so that neither exists without the other
- only if something changed
- without a title, comment, note, key or token in `details`. Only entries about members, invites and password resets hold an email
- with `incidentId` if the change is about an incident. That also puts it in the incident's timeline
- not for an accepted invite or a used password reset. The database functions `identity.join_by_invite` and `app.use_password_reset` write those entries themselves, so a call would record them twice

A new kind of entry needs a name in `AuditAction`. A new route that changes something also goes into the table in [audit.test.ts](../test/audit/audit.test.ts), which checks its entry. The worker writes its own entries, in [investigation.py](../../ai-engine/app/investigation.py).

## Changing existing rows

Forced row-level security also applies to `opspilot_migrator`, which owns the tables. No organization is set during a migration, so a `select`, `update` or `delete` on a protected table finds no rows and reports no error. The exceptions are the tables with a policy for the owner, but do not rely on that for a change.

Lift the force for the change and put it back in the same file:

```sql
alter table things no force row level security;
update things set name = lower(name);
alter table things force row level security;
```

Do this for every protected table the statement reads or writes. Migrations run in a transaction, so no other session sees the table unforced.

Adding a foreign key to a table that already has rows is affected too: Postgres checks no rows and still marks the key valid, even if a row points into another organization. Lift the force on both tables, add the key, then put it back, in the same file:

```sql
alter table things no force row level security;
alter table other_things no force row level security;
alter table other_things
  add foreign key (organization_id, thing_id) references things (organization_id, id);
alter table things force row level security;
alter table other_things force row level security;
```
