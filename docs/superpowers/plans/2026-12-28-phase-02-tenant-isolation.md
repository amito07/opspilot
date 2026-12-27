# Phase 2: Tenant Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One organization can never see or change another's data, proven by tests that connect as the real app database roles.

**Architecture:** A one-time `db-setup` step creates limited database roles and runs plain SQL migrations. Postgres row-level security (RLS) filters every tenant table by an organization ID set for one transaction. Each app gets one small helper that sets it. A test harness inspects the live database and fails when a future table is not protected.

**Tech Stack:** Existing stack plus Kysely 0.29.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 5 "Isolation", 6, 13 and 15 step 1)

## Global Constraints

- Every tenant-owned table has `organization_id`, with RLS enabled **and forced**.
- `opspilot_migrator` owns tables and runs migrations only. `opspilot_api` and `opspilot_worker` are non-owners without `BYPASSRLS`, granted only what they need.
- The organization is set with `set_config('app.org_id', <id>, true)` inside a transaction. With no setting, queries return no rows.
- Child rows use composite foreign keys including `organization_id`.
- IDs are UUIDv7, from Postgres 18's `uuidv7()`.
- Migrations are plain SQL, forward-only, and never edited after they are merged.
- App roles never get `TRUNCATE`, `REFERENCES`, `TRIGGER` or `MAINTAIN`. `TRUNCATE` ignores RLS; this was confirmed on our Postgres.
- Tests use the database `opspilot_test`, never `opspilot`.
- Error messages and logs contain no passwords or connection strings.
- Phase 1 behavior stays the same: ports, `/health`, `/ready` within 3 seconds, and starting without a `.env` file.

## Review Focus

1. **A pooled connection is reused by another organization:** nothing carries over from the last transaction, including after an error (Tasks 3 and 4).
2. **Organization ID is missing, blank or not a UUID:** the helper refuses before running any query (Tasks 3 and 4).
3. **Two organizations' requests run at the same moment:** each sees only its own rows (Task 3).
4. **Someone adds a table later and forgets protection:** the test suite fails and names the table (Task 2).
5. **Upgrading a Phase 1 database, or running setup twice:** it works without losing data or failing (Tasks 1 and 5).

## Files

| Path | Responsibility |
|---|---|
| `apps/api/migrations/*.sql` | Schema history |
| `apps/api/src/database/roles.ts` | Creates and updates the three roles |
| `apps/api/src/database/migrator.ts` | Runs the SQL files with Kysely's migrator |
| `apps/api/src/database/setup.ts` | Command that runs both |
| `apps/api/src/database/schema.ts` | Table types for Kysely |
| `apps/api/src/database/tenant-database.ts` | The API's only way to reach tenant data |
| `apps/api/test/isolation/` | Protection rules and cross-tenant tests |
| `apps/ai-engine/app/tenant.py` | The worker's equivalent helper |

---

### Task 1: Roles and migrations

**Files:**
- Create: `apps/api/migrations/0001_organizations.sql`, `apps/api/src/database/roles.ts`, `migrator.ts`, `setup.ts`
- Modify: `apps/api/package.json` (add `kysely`; script `db:setup`: `node dist/database/setup.js`), root `package.json`
- Test: `apps/api/test/database/setup.test.ts`

**Interfaces:**
- Produces:
  - `interface RolePasswords { migrator: string; api: string; worker: string }`
  - `ensureRoles(admin: Client, database: string, passwords: RolePasswords): Promise<void>`
  - `migrateToLatest(databaseUrl: string): Promise<string[]>`, returning the names it applied
  - `setUpDatabase(options: { adminUrl: string; database: string; passwords: RolePasswords; recreate?: boolean }): Promise<string[]>`
  - `roleUrl(adminUrl: string, database: string, role: string, password: string): string`
  - SQL function `app.current_org_id() returns uuid`
  - root script `db:test`, which builds the API and recreates `opspilot_test`

**Settings read by `setup.js`:** `ADMIN_DATABASE_URL`, `DATABASE_NAME`, `MIGRATOR_DB_PASSWORD`, `API_DB_PASSWORD`, `WORKER_DB_PASSWORD`, and the flag `--recreate`. For local use, unset values default to the port 5434 admin URL and `migrator_dev`, `api_dev` and `worker_dev`.

- [ ] **Step 1: Write the failing tests**

Each test uses its own database, `opspilot_setup_<random>_test`, and drops it afterwards.

```ts
test('applies migrations once, and running again changes nothing', async () => {
  expect(await setUpDatabase(options)).toEqual(['0001_organizations'])
  expect(await setUpDatabase(options)).toEqual([])
})
test('keeps existing data when run again', async () => {
  await setUpDatabase(options)
  await insertOrganization(options.database, 'Acme')
  await setUpDatabase(options)
  expect(await organizationNames(options.database)).toEqual(['Acme'])
})
test('app roles have no special powers', async () => {
  await setUpDatabase(options)
  const roles = await admin.query(`select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
    from pg_roles where rolname in ('opspilot_api', 'opspilot_worker', 'opspilot_migrator')`)
  expect(roles.rows).toHaveLength(3)
  for (const { rolname, ...powers } of roles.rows) {
    expect(Object.values(powers), rolname).toEqual([false, false, false, false])
  }
})
test('app roles belong to no other role', async () => {
  const { rows } = await admin.query(`select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
    where r.rolname in ('opspilot_api', 'opspilot_worker')`)
  expect(rows).toEqual([])
})
test('refuses to recreate a database whose name does not end in _test', async () => {
  await expect(setUpDatabase({ ...options, database: 'opspilot', recreate: true }))
    .rejects.toThrow('Only a database ending in _test can be recreated')
})
test('rejects a password that would break a connection URL, without printing it', async () => {
  const run = setUpDatabase({ ...options, passwords: { ...passwords, api: 'p@ss/1' } })
  await expect(run).rejects.toThrow('API_DB_PASSWORD may only contain letters, numbers, "-" and "_"')
  await expect(run).rejects.not.toThrow('p@ss/1')
})
```

`insertOrganization` and `organizationNames` connect as the admin, which bypasses RLS.

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/database`
Expected: FAIL, because `src/database/setup.ts` does not exist.

- [ ] **Step 3: Write `0001_organizations.sql`**

```sql
create schema app;
grant usage on schema app to opspilot_api, opspilot_worker;

-- After a transaction ends, Postgres resets the setting to '' rather than null.
create function app.current_org_id() returns uuid
  language sql stable
  return nullif(current_setting('app.org_id', true), '')::uuid;

create table organizations (
  id uuid primary key default uuidv7(),
  name text not null check (length(trim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);
alter table organizations enable row level security;
alter table organizations force row level security;
create policy tenant_isolation on organizations
  using (id = app.current_org_id());

grant select, update (name) on organizations to opspilot_api;
grant select on organizations to opspilot_worker;
```

- [ ] **Step 4: Implement**

- `ensureRoles` creates missing roles and sets their password and attributes every time, so changed app passwords take effect on the next start. Quote passwords with `escapeLiteral` from `pg`.
- It revokes all database privileges from `PUBLIC`, then grants `CONNECT` to the three roles, and `CREATE` on the database and `public` schema to the migrator only.
- `setUpDatabase` creates the database if missing and holds a Postgres advisory lock on the `postgres` database for the whole run, because roles are shared by all databases on the server.
- `migrateToLatest` connects as the migrator and uses Kysely's `Migrator` with a provider that reads `migrations/*.sql` in name order and runs each file with `sql.raw`. Kysely's own tables go in the schema `migrations`. On failure, throw an error naming the migration.
- `setup.ts` prints each applied migration, or `Database is up to date`. On error it prints the message alone and exits 1.

- [ ] **Step 5: Verify**

Run: `pnpm --filter @opspilot/api test test/database`
Expected: 6 tests pass.
Run: `pnpm db:test` twice. Expected: exit 0 both times.

- [ ] **Step 6: Commit**

```bash
git add apps/api package.json pnpm-lock.yaml
git commit -m "feat(db): add restricted roles and SQL migrations"
```

---

### Task 2: Tenant tables and the isolation harness

**Files:**
- Create: `apps/api/migrations/0002_services.sql`, `apps/api/src/database/schema.ts`
- Create: `apps/api/test/isolation/protection-rules.ts`, `protection-rules.test.ts`, `cross-tenant.test.ts`, `fixtures.ts`, `apps/api/test/test-database.ts`

**Interfaces:**
- Consumes: `opspilot_test` from `pnpm db:test`, and `app.current_org_id()`.
- Produces:
  - tables `services` and `service_environments`
  - Kysely type `Database` with `organizations`, `services` and `service_environments`
  - `findUnprotected(client: Client): Promise<string[]>`, one readable line per problem
  - `testUrls: { admin: string; api: string; worker: string }`
  - `fixtures`, one entry per tenant table. Later phases must add to it.

- [ ] **Step 1: Write the failing protection tests**

`findUnprotected` checks every table, partition and view outside system schemas:

1. A table that either app role can access has RLS enabled, forced and at least one policy.
2. Every table in `public` has a non-null `organization_id`, except `organizations`.
3. Every foreign key between two tenant tables includes `organization_id` on both sides.
4. Neither app role owns anything or has `TRUNCATE`, `REFERENCES`, `TRIGGER` or `MAINTAIN`.
5. Neither app role can access a view or materialized view. (These can bypass RLS.)

```ts
test('every table in the database is protected', async () => {
  expect(await findUnprotected(client)).toEqual([])
})
test.each([
  ['no RLS', 'create table bad (id uuid, organization_id uuid not null); grant select on bad to opspilot_api', 'bad: row-level security is not enabled'],
  ['RLS not forced', 'create table bad (id uuid, organization_id uuid not null); alter table bad enable row level security; grant select on bad to opspilot_api', 'bad: row-level security is not forced'],
  ['no organization_id', 'create table bad (id uuid)', 'bad: organization_id is missing or nullable'],
  ['simple foreign key', 'create table bad (organization_id uuid not null, service_id uuid references services(id))', 'bad: foreign key bad_service_id_fkey does not include organization_id'],
  ['truncate', 'grant truncate on services to opspilot_worker', 'services: opspilot_worker has TRUNCATE'],
  ['view', 'create view bad as select * from services; grant select on bad to opspilot_api', 'bad: opspilot_api can access a view'],
])('reports %s', async (_name, sql, problem) => {
  await client.query('begin')
  try {
    await client.query(sql)
    expect(await findUnprotected(client)).toContain(problem)
  } finally {
    await client.query('rollback')
  }
})
```

- [ ] **Step 2: Write the failing cross-tenant tests**

They run once as `opspilot_api` and once as `opspilot_worker`. An admin connection creates organizations A and B with random names and one row per table each.

```ts
test('every tenant table has a fixture', async () => {
  expect(Object.keys(fixtures).sort()).toEqual(await tenantTableNames())
})
// for each role and each table:
test('sees only its own rows', ...)        // as A: contains A's id, never B's
test('sees nothing without an organization', ...) // count is 0
test('cannot update another organization', ...)   // as A, on B's id: 0 rows, or error 42501
test('cannot delete another organization', ...)   // same rule
test('cannot insert for another organization', ...) // as A with B's organization_id: error 42501
// for the API role:
test('cannot attach a row to another organization’s service', ...) // error 23503
test('cannot move its own row to another organization', ...)       // error 42501
```

After each write attempt, an admin query confirms B's rows are unchanged. The `42501` cases accept either missing permission or an RLS violation, since both use that code.

- [ ] **Step 3: Run them**

Run: `pnpm db:test`, then `pnpm --filter @opspilot/api test test/isolation`
Expected: FAIL, because `services` does not exist.

- [ ] **Step 4: Write `0002_services.sql`**

- `services`: `id`, `organization_id` references `organizations(id)`, `name` matching `^[a-z0-9][a-z0-9-]{0,62}$`, `created_at`, `updated_at`; unique `(organization_id, id)` and `(organization_id, name)`.
- `service_environments`: `id`, `organization_id`, `service_id`, `name` with the same pattern, `created_at`; unique `(organization_id, id)` and `(organization_id, service_id, name)`; foreign key `(organization_id, service_id)` references `services (organization_id, id)`.
- Both use the same RLS statements as `organizations`, with `organization_id = app.current_org_id()`.
- Grants: API gets `select, insert` on both, plus `update (name, updated_at)` on `services`. Worker gets `select` on both.

- [ ] **Step 5: Verify**

Run: `pnpm db:test`, then `pnpm --filter @opspilot/api test`
Expected: all pass.

Prove that the harness detects a real leak: with admin `psql` on `opspilot_test`, run `alter table services disable row level security`, and rerun `test/isolation`.
Expected: both the protection and the cross-tenant tests fail. Then run `pnpm db:test` to restore it.

- [ ] **Step 6: Commit**

```bash
git add apps/api
git commit -m "feat(db): add service tables and tenant isolation tests"
```

---

### Task 3: API access to tenant data

**Files:**
- Create: `apps/api/src/database/tenant-database.ts`
- Modify: `apps/api/src/database/database.module.ts`, `apps/api/test/health.test.ts` (use `testUrls.api`)
- Test: `apps/api/test/database/tenant-database.test.ts`

**Interfaces:**
- Consumes: `Database` type, `PG_POOL`, `testUrls`.
- Produces: injectable `TenantDatabase` with `run<T>(organizationId: string, work: (trx: Transaction<Database>) => Promise<T>): Promise<T>`, exported from `DatabaseModule`.

`PG_POOL` stays for health checks. Feature code uses only `TenantDatabase`.

- [ ] **Step 1: Write the failing tests**

The pool has `max: 1` except where noted, so every call reuses the same connection.

```ts
test('returns only the given organization', async () => {
  expect(await tenants.run(orgA, serviceNames)).toEqual(['a-service'])
  expect(await tenants.run(orgB, serviceNames)).toEqual(['b-service'])
})
test('leaves nothing behind on the connection', async () => {
  await tenants.run(orgA, serviceNames)
  expect((await pool.query('select * from services')).rows).toEqual([])
})
test('rolls back and leaves nothing behind after an error', async () => {
  await expect(tenants.run(orgA, async (trx) => {
    await insertService(trx, orgA, 'half-done')
    throw new Error('stop')
  })).rejects.toThrow('stop')
  expect((await pool.query('select * from services')).rows).toEqual([])
  expect(await tenants.run(orgA, serviceNames)).toEqual(['a-service'])
})
test('keeps simultaneous organizations apart', async () => { // pool max: 5
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    tenants.run(i % 2 ? orgA : orgB, serviceNames)))
  results.forEach((names, i) => expect(names).toEqual([i % 2 ? 'a-service' : 'b-service']))
})
test.each(['', ' ', 'not-a-uuid', undefined])('refuses organization ID %j', async (id) => {
  const work = vi.fn()
  await expect(tenants.run(id as string, work)).rejects.toThrow('A valid organization ID is required')
  expect(work).not.toHaveBeenCalled()
})
```

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/database/tenant-database.test.ts`
Expected: FAIL, because the module does not exist.

- [ ] **Step 3: Implement**

`run` checks the ID, opens a Kysely transaction, runs `select set_config('app.org_id', ${organizationId}, true)`, then calls `work`. Kysely shares the existing pool, and `DatabaseModule` remains the only place that closes it.

- [ ] **Step 4: Verify and commit**

Run: `pnpm --filter @opspilot/api test`, `lint` and `typecheck`. Expected: all pass.

```bash
git add apps/api
git commit -m "feat(api): add tenant-scoped database access"
```

---

### Task 4: Worker access to tenant data

**Files:**
- Create: `apps/ai-engine/app/tenant.py`, `apps/ai-engine/tests/conftest.py`
- Modify: `apps/ai-engine/tests/test_health.py` (use the worker URL)
- Test: `apps/ai-engine/tests/test_tenant.py`

**Interfaces:**
- Consumes: `opspilot_test` and role `opspilot_worker`.
- Produces: `tenant_transaction(connection: AsyncConnection, organization_id: UUID) -> AsyncIterator[None]`, an async context manager. It takes a connection so that a pool can be added in Phase 4.

- [ ] **Step 1: Write the failing tests**

```python
async def test_sees_only_the_given_organization(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        assert await service_names(worker) == ["a-service"]
    async with tenant_transaction(worker, orgs.b):
        assert await service_names(worker) == ["b-service"]

async def test_nothing_is_left_after_success_or_error(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        pass
    assert await service_names(worker) == []
    with pytest.raises(RuntimeError):
        async with tenant_transaction(worker, orgs.a):
            raise RuntimeError
    assert await service_names(worker) == []

@pytest.mark.parametrize("value", [None, "", "not-a-uuid"])
async def test_refuses_an_invalid_organization(worker, value):
    with pytest.raises(TypeError, match="organization_id must be a UUID"):
        async with tenant_transaction(worker, value):
            pass

async def test_refuses_to_start_inside_another_transaction(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        with pytest.raises(RuntimeError, match="already in a transaction"):
            async with tenant_transaction(worker, orgs.b):
                pass

async def test_worker_cannot_write_services(worker, orgs):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        async with tenant_transaction(worker, orgs.a):
            await worker.execute("update services set name = 'changed'")
```

The nested case matters because psycopg would otherwise use a savepoint, and the inner organization would stay active in the outer block. Async tests use the anyio pytest plugin, already installed with FastAPI, on `asyncio.SelectorEventLoop`.

- [ ] **Step 2: Run them**

Run: `uv run --directory apps/ai-engine pytest tests/test_tenant.py`
Expected: FAIL with an import error for `app.tenant`.

- [ ] **Step 3: Implement `tenant_transaction`**

Check the type, check that the connection is idle, then open `connection.transaction()` and run `select set_config('app.org_id', %s, true)`.

- [ ] **Step 4: Verify and commit**

Run: `uv run --directory apps/ai-engine pytest`, plus `ruff check .`, `ruff format --check .` and `mypy app`. Expected: all pass.

```bash
git add apps/ai-engine
git commit -m "feat(ai-engine): add tenant-scoped database access"
```

---

### Task 5: Use the restricted roles everywhere

**Files:**
- Modify: `docker-compose.yml`, `apps/api/Dockerfile` (include `migrations/`), `package.json`, `.env.example`, `.github/workflows/ci.yml`, `README.md`, `docs/TRACKER.md`
- Create: `apps/api/migrations/README.md`

**Interfaces:**
- Consumes: `setup.js`, and the roles from Task 1.
- Produces: Compose service `db-setup`; `pnpm check` runs `db:test` first, then all checks in parallel.

- [ ] **Step 1: Wire up Compose**

- `db-setup` uses the API image, runs `node dist/database/setup.js` once, and is the only service given the admin URL.
- `api` and `ai-engine` wait for `db-setup` with `service_completed_successfully`. `docker compose up --wait` was tested with this pattern: it returns 0 when setup succeeds and fails when setup fails.
- `api` connects as `opspilot_api` and `ai-engine` as `opspilot_worker`. Their passwords come from `API_DB_PASSWORD` and `WORKER_DB_PASSWORD`, with the Task 1 defaults.

- [ ] **Step 2: Verify the upgrade from Phase 1**

Without deleting the existing volume, run `pnpm stack:up`, then `pnpm smoke`.
Expected: four `PASS` lines. `docker compose logs db-setup` lists both migrations.
Run `pnpm stack:up` again. Expected: `Database is up to date`.

- [ ] **Step 3: Verify the running apps use the right roles**

Run as admin: `select distinct usename from pg_stat_activity where datname = 'opspilot' and usename like 'opspilot%'` after calling both `/ready` endpoints. The AI engine opens a short connection for each check, so confirm it with `docker compose exec ai-engine python -c` and `select current_user`.
Expected: `opspilot_api` and `opspilot_worker`. Neither container's environment contains the admin password.

- [ ] **Step 4: Verify a failed setup stops the apps**

Run with `API_DB_PASSWORD=bad@value docker compose up -d --wait`.
Expected: a non-zero exit code, and a clear message in the `db-setup` log that does not contain the value. Then run `pnpm stack:up` normally and `pnpm smoke`. Expected: four `PASS` lines.

- [ ] **Step 5: Update CI and documentation**

- CI needs no new commands, because `pnpm check` prepares the test database.
- `migrations/README.md` covers: naming, never editing a merged file, the RLS block to copy, adding a fixture, and that migrations changing existing rows must handle forced RLS, which also applies to the table owner.
- README: the new password settings, and that app passwords can be changed later by editing `.env` and running `pnpm stack:up`.

- [ ] **Step 6: Verify the phase goal**

Run: `pnpm check` and `pnpm smoke`
Expected: all pass.

- [ ] **Step 7: Commit, review, then mark the phase**

```bash
git add .
git status --short   # confirm no .env file is staged
git commit -m "feat: run both apps with restricted database roles"
```

After the final review and its fixes, set Phase 2 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- Login, credential lookup and job claiming happen before the organization is known. The spec's narrow `SECURITY DEFINER` functions arrive with those features (Phases 3 to 5). Forced RLS applies to the table owner too, so they will need their own no-login owner role.
- `users` will not have an `organization_id`. Phase 5 must add it as a named, justified exception to rule 2.
