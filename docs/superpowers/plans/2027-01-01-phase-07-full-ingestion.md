# Phase 7: Full Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. The user chose the native approach. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ingestion takes deployments, stores a repeated record once, limits how much one credential can send, and removes telemetry after 14 days.

**Architecture:** Telemetry tables become partitioned by UTC day, and the API creates and drops the days through two narrow database functions. Each batch first counts against its credential's quota in a short transaction, is then parsed as today, and is stored in a second transaction in which a unique key skips repeats. No queue and no new service.

**Tech Stack:** What the repository has: NestJS, Kysely, PostgreSQL 18, Vitest, pytest. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`, sections 4 to 7

## Decisions to check

These go beyond the design or choose between readings of it.

1. **The API does the daily cleanup, not the AI engine.** Ingestion fails on a day that has no partition, so whatever takes records in must also make the days. It works even when the AI engine is off.
2. **Deployments are partitioned and expire after 14 days too.** The design partitions only logs and metrics. One mechanism for all is simpler than a second kind of cleanup. Evidence, reports and incidents stay.
3. **Retention is set with `TELEMETRY_RETENTION_DAYS` at database setup.** The API role cannot pass a number, so a stolen API password cannot be used to shorten it. **Lowering the setting permanently deletes older telemetry** within an hour of the next `pnpm stack:up`.
4. **Two identical records with the same timestamp count as one,** unless they have different `eventId`s. The comparison uses the record as stored, so a difference only in a dropped attribute does not count.
5. **The quota counts every record sent,** also rejected and repeated ones, because they cost the same work. A refused batch is not counted, or a sender that keeps trying would never get through.
6. **The limit of 1,000 series is per UTC day.** A limit for all time would fill up with the names of old pods and then block new ones forever.
7. **`POST /v1/integrations/test` is called with the credential,** not by a signed-in person. OpsPilot never stores a key, so only its holder can test it.
8. **The example senders in Node.js and Python move to Phase 15,** next to the integration guide. This phase documents the rules they must follow.

## Global Constraints

- Migrations start at `0014`. Never edit `0001` to `0013`.
- Limits: 500 records and 1 MB per request, 16 KB per record, 50 attributes, up to 24 hours old or 5 minutes ahead.
- Quota: 6,000 records per minute and credential by default. Over it: `429` with `Retry-After`.
- Retention: 14 days by default for the whole installation. Days exist 7 days ahead. A day is a UTC day.
- At most 1,000 distinct series per service and environment.
- `ingestion_rejections` stores reason, field name and count, never the rejected content.
- The API role stays unable to read, change or delete logs, metrics and deployments.
- Every table, each partition included, has a non-null `organization_id` and forced row-level security. App roles get no privilege on partitions or their schema.
- Every new route goes into `ROUTES`, every change by a person into the table in `audit.test.ts`, and every new table into the isolation fixtures, `TABLES` in `scripts/stack.mjs` and, if the worker's tests fill it, the clean-up in `conftest.py`.
- Tests use the server on port 5435. The development database is the user's data.
- Per task, run only the named tests. The full `pnpm check`, the smoke tests and one independent review come at the end.
- If something outside this plan turns out to be big, stop and ask. Ask before merging. Never push.

## Review Focus

1. A sender times out and sends the same batch again while the first is still being stored: each record is stored once, and neither request fails. (Task 3)
2. The stack was off for weeks and only the API is started again: the first batch is stored. (Task 2)
3. Cleanup starts while an investigation reads or batches arrive: nobody gets an error, and nobody waits longer than about 2 seconds. (Task 2)
4. A service at its series limit sends one batch with known and new series: the known ones are stored, and only the new ones are rejected. (Task 6)
5. An admin allows an attribute whose name looks harmless, and a secret arrives in it: the value is scrubbed like any other. (Task 7)

## Files

| File | Responsibility |
|---|---|
| `apps/api/test/**/*.speed.ts`, `vitest.speed.config.ts` | Tests that measure time |
| `migrations/0014_partitioned_telemetry.sql` | Rebuilt tables, the `telemetry` schema, creating and dropping days |
| `src/ingestion/telemetry-days.ts` | Runs both functions at start and every hour |
| `src/ingestion/record-key.ts` | The key that recognizes a repeat |
| `migrations/0015_ingestion_usage.sql`, `src/ingestion/quota.ts` | Quota and last use |
| `src/ingestion/integrations.controller.ts` | `POST /v1/integrations/test` |
| `migrations/0016_deployments.sql` | `deployment_events` |
| `migrations/0017_rejections_and_series.sql`, `src/ingestion/rejections.ts`, `src/ingestion/series.ts` | Rejection counts and the series limit |
| `migrations/0018_service_attributes.sql`, `src/redaction/custom-attributes.ts` | Attribute names per service |

Paths without a folder in front are in `apps/api`.

---

### Task 1: Speed tests run on their own

**Files:**
- Create: `apps/api/vitest.speed.config.ts`, `apps/api/test/redaction/fastest-run.ts`, `scrub.speed.ts`, `scrub-written.speed.ts`
- Rename: `test/redaction/hostile-input.test.ts` to `hostile-input.speed.ts`
- Modify: `scrub.test.ts`, `scrub-written.test.ts`, `apps/api/package.json`, root `package.json`, `apps/api/tsconfig.json`, `README.md`

**Interfaces:**
- Produces: `fastestRun(work: () => unknown, runs?: number): number`, and the root command `pnpm speed`. It is not named `check:speed`, because `pnpm check` starts everything with that prefix at once.

They take 94 seconds alone (measured 2027-01-01, 520 tests together with the other tests of these files). Today they run next to everything else, which is why they fail on a busy computer. The AI engine's time limits are generous and stay.

- [ ] **Step 1: Note the count.** Run `pnpm --filter @opspilot/api exec vitest run test/redaction/scrub.test.ts test/redaction/scrub-written.test.ts test/redaction/hostile-input.test.ts`. Expected: 520 passed.
- [ ] **Step 2: Move every test that reads `performance.now()`** ("stays fast", "is fast for", "takes time in proportion", "takes linear time") into the `.speed.ts` files, with unchanged texts and limits. `vitest.speed.config.ts` extends the normal config with `include: ['test/**/*.speed.ts']` and `fileParallelism: false`.
- [ ] **Step 3: Add the scripts.** API: `"test:speed": "vitest run --config vitest.speed.config.ts"`. Root: `"speed": "pnpm --filter @opspilot/api test:speed"`, and `check` ends with `&& pnpm speed`. CI needs no change, because it runs `pnpm check`.
- [ ] **Step 4: Verify.** `grep -rl "performance.now" apps/api/test --include=*.test.ts` prints nothing. The normal and the speed run of these files together have 520 tests, all passing. `pnpm check:api-lint` and `pnpm check:api-types` pass and cover the new files.
- [ ] **Step 5: Prove they still notice.** Temporarily add a quadratic pattern, `/(a+)+$/`, to `scrub`. Expected: `pnpm speed` fails. Undo it.
- [ ] **Step 6: Commit** as `test(api): run the speed tests on their own`.

---

### Task 2: Telemetry by day, removed after 14 days

**Files:**
- Create: `migrations/0014_partitioned_telemetry.sql`, `src/ingestion/telemetry-days.ts`, `test/ingestion/telemetry-days.test.ts`, `test/database/partition-upgrade.test.ts`
- Modify: `src/database/setup.ts`, `src/ingestion/ingestion.module.ts`, `test/isolation/protection-rules.ts`, `apps/ai-engine/app/evidence.py`, `apps/ai-engine/tests/conftest.py`, `docker-compose.yml`, `.env.example`

**Interfaces:**
- Produces, in SQL:
  - `telemetry.create_day(day date) returns integer`: for each partitioned table in `public`, creates the day if it is missing, and returns how many it created
  - `telemetry.retention_days() returns integer`: a constant, 14 after the migration
  - `app.create_telemetry_days() returns integer`: yesterday to 7 days ahead
  - `app.drop_expired_telemetry() returns integer`: drops days that ended at least `retention_days()` ago
- Produces, in TypeScript: `TelemetryDays` with `update(): Promise<void>`, and `SetUpOptions.retentionDays?: number`.
- Later migrations that add a partitioned table end with `select app.create_telemetry_days();`.

**The tables.** `application_logs` and `metric_samples` keep their columns, checks, grants, policy and foreign key. They change in this:
- `partition by range (timestamp)`, primary key `(id, timestamp)`.
- New column `record_key bytea not null default uuid_send(gen_random_uuid())`, with a length of 16 to 32 bytes. The default makes a row unique, so rows from before and rows that tests insert need none.
- `unique (organization_id, service_id, environment_id, timestamp, record_key)`. It replaces the old index, which had the same first four columns.

**The migration** renames the old tables, lifts their forced row-level security, creates the new ones and every day that the old rows need, copies all rows with their IDs, and drops the old tables. It is one transaction, and it raises an error if the number of rows differs.

**The days.** They live in a new schema `telemetry` and are named `application_logs_20270101`. App roles get no `usage` on it, and reach the rows only through the parent table. `create_day` also enables and forces row-level security on each and adds the policy `tenant_isolation`, because the rules in `protection-rules.ts` apply to partitions as well.

**The functions in `app`** are `security definer` with a fixed `search_path`, `timezone = 'UTC'` and `lock_timeout = '2s'`, take no argument, and return 0 at once if another session holds their advisory lock. There are two, so that a cleanup that cannot get its lock does not undo new days. They visit the tables by name in descending order, which is the order in which ingestion locks `metric_series` and `metric_samples` (Task 6).

**Setup** runs `create or replace` on `telemetry.retention_days()` with the checked number after every migration run, then `app.create_telemetry_days()`. `TELEMETRY_RETENTION_DAYS` must be a whole number from 2 to 90; anything else stops setup with `TELEMETRY_RETENTION_DAYS must be 2-90`. Less than 2 would drop records that are still accepted.

**`TelemetryDays`** calls `update` before the API listens and then every hour. `update` runs both functions, each with its own error handling: a failure is logged as one line without details of the database, tried again after a minute, and never stops the API from starting. The timer ends on shutdown.

- [ ] **Step 1: Write the failing tests.** Those that create or drop days use a database of their own, as `setup.test.ts` does.

  `partition-upgrade.test.ts`: set up a database up to `0013`, add two organizations with logs and metrics of 3 different days, then migrate:
  - every row is there with the same ID and values, under the same organization
  - identical old rows all remain

  `telemetry-days.test.ts`:
  - `'creates yesterday to 7 days ahead'`: 9 days for each table; running again returns 0
  - `'drops a day 14 days after it ended'`: with rows 13, 14, 15 and 16 days old, exactly the rows of days that ended at least 14 days ago are gone
  - `'keeps incidents, evidence and reports'` whose source rows were dropped
  - `'uses the retention from setup'`: set up again with `retentionDays: 3`; rows from 5 days ago go
  - `'refuses a retention of'` 0, 1, 91, 1.5 and `"x"`
  - `'stores a batch when no day existed'`: drop all days, start the app, send a batch, get `202` (Review Focus 2)
  - `'gives up on a locked table and does not block'`: with an open read on `application_logs`, `update` ends within 4 seconds, an insert waiting behind it succeeds, and after the read ends the next `update` drops the day (Review Focus 3)
  - `'two updates at once do not fail'`
  - `'an app role cannot use telemetry.*'` as `opspilot_api` and as `opspilot_worker`, and the worker cannot run either function in `app`
- [ ] **Step 2: Run them.** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/ingestion/telemetry-days.test.ts test/database`. Expected: FAIL, because the functions do not exist.
- [ ] **Step 3: Write the migration, setup and `TelemetryDays`.** Add the two functions in `app` to `ALLOWED_EXCEPTIONS`: "Takes no argument. Creates empty days / drops only days past the retention that setup has set".
- [ ] **Step 4: Adapt the worker.** In `evidence.py`, the excerpt query that reads by ID also filters by organization and by the window, so that Postgres opens one or two days and not all. In `conftest.py`, `Telemetry.log` and `Telemetry.metric` call `telemetry.create_day` for the row's day first, because those tests use fixed dates.
- [ ] **Step 5: Run** `pnpm db:test`, then at the same time `pnpm --filter @opspilot/api exec vitest run test/ingestion test/database test/isolation test/incidents/report.test.ts` and `uv run --directory apps/ai-engine pytest`. Expected: PASS.
- [ ] **Step 6: Commit** as `feat(api): keep telemetry by day and remove it after 14 days`.

---

### Task 3: A repeated record is stored once

**Files:**
- Create: `src/ingestion/record-key.ts`, `test/ingestion/record-key.test.ts`, `test/ingestion/duplicates.test.ts`
- Modify: `src/ingestion/records.ts`, `src/ingestion/ingestion.service.ts`, `test/ingestion/*.test.ts`, `test/credentials/credentials.test.ts`, `scripts/story.mjs`, `scripts/smoke-ingest.mjs`

**Interfaces:**
- Produces: `recordKey(eventId: string | undefined, record: object): Buffer`; parsed records gain `recordKey: Buffer`; `IngestionResult` becomes `{ accepted: number; duplicates: number; rejected: { index: number; reason: Reason }[] }`.

**Rules:**
- `eventId` is optional text of 1 to 200 characters. Otherwise the record is rejected as `invalid_event_id`.
- The key is the SHA-256 of `event:` and the `eventId`, or of `record:` and the JSON of the scrubbed record with sorted attribute names. The `eventId` itself is never stored or logged, because it could hold anything.
- The insert uses `on conflict do nothing` without naming a target. The API then still needs no right to read.
- Rows are sorted by timestamp and key before the insert. Otherwise two batches with the same records in another order could block each other, and Postgres would end one.
- `accepted` is the number of new rows, `duplicates` the rest of the valid ones. The three numbers add up to the batch.

- [ ] **Step 1: Write the failing tests.**

  `record-key.test.ts`: the same record with its fields in another order has the same key. Another message, attribute or value gives another key. An `eventId` equal to a record's JSON does not give that record's key.

  `duplicates.test.ts`, for logs and for metrics:

```ts
await send(key, { records: [first, second] }).expect(202, { accepted: 2, duplicates: 0, rejected: [] })
await send(key, { records: [first, second, third] }).expect(202, { accepted: 1, duplicates: 2, rejected: [] })
await send(key, { records: [fourth, fourth] }).expect(202, { accepted: 1, duplicates: 1, rejected: [] })
```

  - two records that differ only in `eventId` are both stored
  - the same `eventId` and timestamp with another message is a duplicate, and the first stays
  - records that differ only in an attribute that is dropped are duplicates
  - the same record from two environments, and from two organizations, is stored for each
  - `eventId` of `''`, 201 characters, `5` and `null` gives `invalid_event_id`
  - `'a retry while the first is being stored'`: 10 rounds of the same 500 records sent 4 times at once, each in another order: all `202`, 500 rows, `accepted` adds up to 500 (Review Focus 1)
  - a planted secret as `eventId` is nowhere in the database, the answer or the output
- [ ] **Step 2: Run them.** `pnpm --filter @opspilot/api exec vitest run test/ingestion`. Expected: FAIL, `eventId` is an `unknown_field` and `duplicates` is missing.
- [ ] **Step 3: Implement,** then give the existing tests that send identical records a different message for each.
- [ ] **Step 4: Run** `pnpm --filter @opspilot/api exec vitest run test/ingestion test/credentials`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(api): store a repeated record once`.

---

### Task 4: Quotas, last use and the connection test

**Files:**
- Create: `migrations/0015_ingestion_usage.sql`, `src/ingestion/quota.ts`, `src/ingestion/integrations.controller.ts`, `test/ingestion/quota.test.ts`, `test/ingestion/integrations.test.ts`
- Modify: `src/config.ts`, `src/credentials/credential.guard.ts`, `src/credentials/credentials.service.ts`, `src/ingestion/ingestion.service.ts`, `src/database/schema.ts`, `docker-compose.yml`, `.env.example`, `scripts/stack.mjs`, isolation fixtures, `test/auth/routes.ts`, `test/test-app.ts`

**Interfaces:**
- Produces: `CredentialScope` gains `credentialId: string`; `AppConfig` gains `recordsPerMinute: number`; `useQuota(trx: Transaction<Database>, scope: CredentialScope, records: number, limit: number): Promise<void>`, which throws the `429`; `Credential` gains `lastUsedAt: Date | null`.

**Rules:**
- `ingestion_usage` has one row per credential: `id`, `organization_id`, `credential_id`, `window_start`, `records`, `last_used_at`, unique on `(organization_id, credential_id)`, with the composite foreign key to the credential. One row each means nothing to clean up. The API may select, insert, and update the last three columns; the worker nothing.
- One `insert ... on conflict do update ... where` counts and decides, so that parallel batches cannot both take the last places. It uses the database's clock. A new minute starts at the batch's size. A stored `window_start` at or after the current minute counts as the current one, so that a clock set back gives no free quota.
- It runs in its own transaction after the envelope check and before parsing. Parsing is the expensive part, and no lock is held during it.
- The `429` has the code `quota_exceeded`, the message `This credential has reached its limit of records per minute`, and `Retry-After` with the whole seconds until the minute ends, at least 1.
- `INGESTION_RECORDS_PER_MINUTE` must be a whole number from 500 to 1,000,000, by default 6,000. Less than 500 could never let a full batch through.
- `0015` drops and creates `app.find_credential` again with the same arguments and an added `credential_id`.
- `POST /v1/integrations/test` needs a credential with any capability. The guard refuses a route that names none, and that stays: this route says `@RequiresCapability('any')`. It takes no body or `{}`. It answers `200` with `{ service: { id, name }, environment: { id, name }, capabilities }`, stores no telemetry, and counts as a use with 0 records, so it also works when the quota is used up.

- [ ] **Step 1: Write the failing tests.**

  `quota.test.ts`, with an app started at 500 records per minute. A test that counts over several requests first moves `window_start` to the next minute as the administrator, so that a minute ending in between cannot make it fail:
  - 300 records pass, then 201 get `429`, then 200 pass. The refused batch is neither stored nor counted
  - `Retry-After` is a whole number of at least 1
  - with `window_start` a minute ago, a full batch passes
  - rejected and repeated records count
  - 10 batches of 100 at once: exactly 5 pass
  - another credential of the same service is not affected
  - a `400` and a `403` for a missing capability count nothing
  - the config refuses 0, 499, 1,000,001, 1.5 and `x`

  `integrations.test.ts`: the exact answer, for each single capability and with a used-up quota. `401` for a wrong, expired and revoked key, and for a session cookie. `400` for a body with a field.

  `credentials.test.ts`: `lastUsedAt` is `null` at first, and is set by a batch and by the connection test, but not by a refused request.
- [ ] **Step 2: Run them.** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/ingestion/quota.test.ts test/ingestion/integrations.test.ts`. Expected: FAIL with `202` instead of `429`, and `404`.
- [ ] **Step 3: Implement.** In `stack.mjs`, `ingestion_usage` goes before `integration_credentials`, and the removal also locks the organization's credentials, so that no batch adds a usage row during it.
- [ ] **Step 4: Run** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/ingestion test/credentials test/auth test/isolation test/operator test/config.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(api): limit records per credential and show its last use`.

---

### Task 5: Deployments

**Files:**
- Create: `migrations/0016_deployments.sql`, `test/ingestion/deployments.test.ts`
- Modify: `src/ingestion/{records,ingestion.controller,ingestion.service}.ts`, `src/database/schema.ts`, `scripts/stack.mjs`, isolation fixtures, `test/auth/routes.ts`

**Interfaces:**
- Produces: `parseDeployment(input: unknown, now: Date): Parsed<Deployment>` and `storeDeployments(scope, body)`. `deployment_events` is what Phase 10's `get_deployment_history` will read.

| Field | Rule | Reason if not |
|---|---|---|
| `timestamp` | As for logs | As for logs |
| `version` | Required, 1 to 200 characters, and scrubbing must not change it | `invalid_version` |
| `status` | `started`, `succeeded`, `failed` or `rolled_back`; `succeeded` if left out | `invalid_status` |
| `description` | Optional, up to 1,000 characters, scrubbed | `invalid_description` |
| `eventId`, `serviceId`, `environment` | As for logs | As for logs |

There are no attributes. A commit can be the version. The table is partitioned like the others, with the same key, policy and grants: the API only inserts, the worker only reads.

- [ ] **Step 1: Write the failing tests:** each row of the table with its limit and one step beyond, `attributes` as `unknown_field`, one bad record between good ones, a repeat, and the quota shared with logs. A credential without `deployments` gets `403`. Add `description` and `version` to the planted-secrets test.
- [ ] **Step 2: Run** `pnpm --filter @opspilot/api exec vitest run test/ingestion/deployments.test.ts`. Expected: FAIL with `404`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/ingestion test/auth test/isolation`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(api): accept deployments`.

---

### Task 6: Rejection counts and the series limit

**Files:**
- Create: `migrations/0017_rejections_and_series.sql`, `src/ingestion/rejections.ts`, `src/ingestion/series.ts`, `test/ingestion/rejections.test.ts`, `test/ingestion/series.test.ts`
- Modify: `src/ingestion/{records,ingestion.service}.ts`, `src/database/schema.ts`, `scripts/stack.mjs`, isolation fixtures

**Interfaces:**
- Produces: `recordRejections(trx, scope, source: Capability, reasons: Reason[]): Promise<void>`; `admitSeries(trx, scope, keys: Buffer[]): Promise<Set<string>>`, which gives the admitted keys as hex; the reason `too_many_series`.

**Rejections:**
- `ingestion_rejections` has one row per environment, source, reason and field, with `count`, `first_seen_at` and `last_seen_at`. The number of rows is limited by the number of reasons, so nothing needs cleaning up.
- `field` comes from a fixed list in the code that gives the field for each reason, never from the input. It is empty for `invalid_record`, `unknown_field`, `record_too_large`, `too_many_series`. The name of an unknown field is content, and could be a secret.
- They are added last in the transaction that stores the batch, in order of reason. A batch in which every record is bad also counts. Batches refused as a whole do not.

**Series:**
- A series is a name, type, unit and the kept attributes. Its key is their SHA-256.
- `metric_series` is partitioned by day like the telemetry. Its `timestamp` is the start of the UTC day on which the batch arrives, and `record_key` holds the series. So it cleans itself up.
- `admitSeries` first looks for the batch's keys of today. Only if some are new does it take an advisory transaction lock for the environment, count, and add as many as fit, in the order of the batch.
- Records of the other series are rejected at their own index as `too_many_series`. `rejected` stays sorted by index.
- The limit of 1,000 is a constant in `series.ts`.

- [ ] **Step 1: Write the failing tests.**

  `rejections.test.ts`: two batches with two bad timestamps, one bad severity and one unknown field each give three rows with the counts 4, 2 and 2, the right fields, and nothing from the input. Repeats do not count. Five batches at once add up correctly.

  `series.test.ts`, with 999 series of today inserted as the administrator:
  - a batch with one known and two new series stores the known and the first new one, and rejects the other as `too_many_series` (Review Focus 4)
  - at the limit, known series are still accepted
  - another environment of the service has its own limit
  - 1,000 series from yesterday do not count
  - two batches at once, each with 5 new series, end with exactly 1,000
  - only a different dropped attribute is not a new series
- [ ] **Step 2: Run them.** Expected: FAIL, because the tables do not exist.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/ingestion test/isolation`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(api): count rejected records and limit metric series`.

---

### Task 7: Attribute names per service

**Files:**
- Create: `migrations/0018_service_attributes.sql`, `src/redaction/custom-attributes.ts`, `test/redaction/custom-attributes.test.ts`, `test/services/attributes.test.ts`
- Modify: `src/redaction/attributes.ts`, `src/services/{services.controller,services.service}.ts`, `src/ingestion/{records,ingestion.service}.ts`, `src/audit/audit.ts`, `src/database/schema.ts`, `test/auth/routes.ts`, `test/audit/audit.test.ts`

**Interfaces:**
- Produces: `isAllowedName(name: string): boolean`; `filterAttributes(input, extraNames?: readonly string[])`; the parsers take the extra names as an optional third argument.

**Rules:**
- `services` gains `attributes text[] not null default '{}'`. The API may update it.
- `PUT /v1/services/:id/attributes` with `{ "attributes": ["tenant.plan"] }` replaces the list. Admins only. It answers with the service, and every answer with a service shows its `attributes`.
- At most 20 different names, each matching `^[A-Za-z][A-Za-z0-9._-]{0,63}$`, and scrubbing must not change them.
- The fixed deny list compares the name in lower case without `.`, `_` and `-`. A name is refused if it contains `authorization`, `cookie`, `password`, `passwd`, `pwd`, `secret`, `token`, `credential`, `apikey`, `privatekey`, `session`, `sql`, `statement`, `querytext`, `parameter`, `body`, `header`, `urlfull` or `urlquery`. It refuses some harmless names, such as `token.count`, on purpose.
- The answer is the usual `400` for a field and does not repeat the name.
- The list is checked again on every batch, so that a longer deny list also stops names stored earlier.
- The quota transaction reads the names, so a batch needs no extra one. A change works from the next batch on.
- The audit action is `service.attributes_changed` with `{ added, removed }`. The same list again changes nothing and leaves no entry.

- [ ] **Step 1: Write the failing tests.**

  `custom-attributes.test.ts`: refuses each word of the deny list, also as `DB.Statement`, `x-api-key`, `http.request.body.text`, `db.query.parameter.0` and `Set_Cookie`; refuses `__proto__`, `''`, 65 characters and a planted token; allows `tenant.plan`, `cart.size` and `feature_flag`.

  `attributes.test.ts`: an engineer and a viewer get `403`, and an admin of another organization `404`. An added name is stored from the next batch on, in logs and metrics, and only for that service. A removed one is dropped again. Every planted secret sent as the value of `tenant.plan` is scrubbed (Review Focus 5). A denied name put into the table by the administrator is ignored. 21 names and a repeated name give `400`. The audit entry has the exact lists.
- [ ] **Step 2: Run them.** Expected: FAIL with `404`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/redaction test/services test/ingestion test/audit test/auth test/isolation`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(api): let admins allow more attributes per service`.

---

### Task 8: Prove it, document it, review it

**Files:** `scripts/smoke-ingest.mjs`, other scripts where row counts change, `docs/sending-telemetry.md`, `README.md`, `migrations/README.md`, the design doc, `docs/TRACKER.md`

- [ ] **Step 1: Extend `pnpm smoke:ingest`.** On the running stack it also: tests the connection; sends a deployment; sends the log batch again and gets only duplicates; finds the rejection counts; and fills the quota with valid batches until `429` with `Retry-After`. Planted secrets go into an `eventId`, a deployment's description and an unknown field's name. It still removes everything it made.
- [ ] **Step 2: Document it.**
  - `sending-telemetry.md`: deployments, `eventId`, `duplicates`, the quota, the series limit, the new reasons and codes, the connection test, attributes per service, and 14 days. New section "When to send again": after `429` wait for `Retry-After`; after a timeout or `5xx` send the same records again, with growing pauses; never repeat another `4xx`; keep a limited buffer and drop data rather than slow your application down.
  - README: both settings, `pnpm speed`, and a clear warning that lowering the retention deletes data.
  - `migrations/README.md`: how to add a partitioned table.
  - Design: decisions 1, 2, 6 and 8 above.
- [ ] **Step 3: Back up the development database,** note its row counts, then run `pnpm stack:up`. Expected: `0014` to `0018` applied, the same rows apart from telemetry older than 14 days. If there is any such telemetry, stop and ask before this step.
- [ ] **Step 4: Run the whole `pnpm check` on its own.** Expected: exit 0. Then, one after another, `pnpm smoke`, `smoke:ingest`, `smoke:login`, `smoke:incidents` and `demo`. Expected: only `PASS` lines and no rows left behind.
- [ ] **Step 5: Break one thing at a time on a copy:** store without `record_key`, skip `useQuota`, and drop a day too early. Expected: a test fails each time.
- [ ] **Step 6: Commit** as `feat: prove full ingestion on the running stack`.
- [ ] **Step 7: One independent review** of the whole branch, with the Review Focus above. Fix its critical and important findings, each with a test that failed first, and run `pnpm check` again.
- [ ] **Step 8: Set Phase 7 to 🟢** in the tracker with its proof, remove the two Phase 3 leftovers that are done, and add new ones. Commit, then ask about merging.

## Left for later phases

- **Phase 8:** the simulator, which sends deployments through the public API.
- **Phase 10:** the agent's use of deployments. Until then, they are stored but no report mentions them.
- **Phase 12:** showing connection health from `last_seen_at`, the rejection counts and `lastUsedAt`, and a route for the counts. Until then, they can only be read in the database.
- **Phase 15:** purging single records, counters for ingestion, a load test with a million rows, and the example senders.
- **Before outside customers:** a limit for requests without a valid credential, and for the number of requests. The quota counts records only.
