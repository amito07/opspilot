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
- App roles own nothing, never get `truncate`, `references`, `trigger` or `maintain`, and cannot use views, or tables outside `public`.
- App roles cannot run `security definer` functions. Revoke the default with `revoke execute on function ... from public`.

A reviewed exception for a policy or a function goes in `ALLOWED_EXCEPTIONS` in that file, with the reason.

## Adding a fixture

Add an entry for the table to [fixtures.ts](../test/isolation/fixtures.ts), after the tables it points to. The cross-tenant tests are built from it, and they expect an `id` column.

| Field | Value |
|---|---|
| `tenantColumn` | `'organization_id'` |
| `parents` | The tables its foreign keys point to, without `organizations` |
| `row` | A new valid row for the given organization, using the parent ids passed in |
| `change` | New values for an update, in columns the app roles may update if there are any |
| `bulkChange` | The same, but safe to write to many rows: no unique column if another can be updated |
| `grants` | Exactly what the SQL grants each app role, listed in this order: `select`, `insert`, `update`, `delete` |

## Changing existing rows

Forced row-level security also applies to `opspilot_migrator`, which owns the tables. No organization is set during a migration, so a `select`, `update` or `delete` on a protected table finds no rows and reports no error.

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
