# Phase 3: First Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An application can send logs and metrics with a credential. They are stored under the right organization, and planted secrets are nowhere in the database or app logs.

**Architecture:** An operator command creates an organization and a credential. The API looks the credential up through one narrow database function, then validates, redacts and inserts the batch in a single tenant transaction. Validation and redaction are pure functions, so they can be tested hard without a database.

**Tech Stack:** Existing stack. No new dependencies: Node's `crypto` and `util.parseArgs` are enough.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 5 "Ingestion credentials", 6, 7, 11 error format, 15 step 2)

## Global Constraints

- Credential format `opk_<keyId>_<secret>` with a 256-bit random secret, shown once and stored as a SHA-256 hash.
- A credential is scoped to one organization, service, environment and set of capabilities (`logs`, `metrics`, `deployments`). It can expire and be revoked.
- Identity comes only from the credential. A payload `serviceId` or `environment` that disagrees is rejected with `403 scope_mismatch`; a payload `organizationId` is always rejected.
- Limits: 500 records, 1 MB per request, 16 KB per record, 50 attributes per record. Records may be up to 24 hours old or 5 minutes in the future.
- Success is `202`. A malformed envelope is `400`. One bad record does not reject the batch.
- Metrics are `gauge` and `delta` only.
- Redaction happens in memory, before storage. Unknown attributes are dropped. Query strings are always dropped.
- Errors use `{ "error": { "code", "message", "details" } }`.
- No response, log line or error may contain telemetry content, a credential, a password or a connection string.
- Every new table follows `apps/api/migrations/README.md` and gets a fixture. Files `0001` and `0002` are never edited.
- `/health` and `/ready` keep their current responses, and `/ready` still answers within 3 seconds.
- Tests use the server on port 5435, never the development database.

## Review Focus

1. **A malformed request body containing a secret:** NestJS puts a piece of the body in its JSON error message. Neither the response nor the logs may repeat it (Task 4).
2. **A log message built to make redaction slow:** a full 1 MB batch of near-matches must not freeze the API (Task 2).
3. **Characters Postgres refuses (`\u0000`, half of a surrogate pair):** one such record must not fail the batch, and must not hide a secret from redaction (Tasks 2 and 4).
4. **A revoked, expired or slightly wrong credential:** the same `401` for each, so the answer reveals nothing (Tasks 1 and 4).
5. **Two organizations sending at the same moment:** each batch lands only under its own organization (Task 4).

## Decisions made in this plan

- **No `BYPASSRLS` role.** The lookup function is owned by `opspilot_migrator`, which already owns every table. One extra policy lets that role alone read `integration_credentials`. This is narrower than the role that bypasses all protection, which the Phase 2 plan expected.
- **The operator command connects as `opspilot_migrator`**, because the API role must not be able to create organizations. It sets `app.org_id`, so row-level security still applies to it.
- **Plain tables for now.** Daily partitions arrive with the 14-day cleanup in Phase 7, while the tables hold only test data.
- **Unknown record fields reject the record** with a reason, so that a sender notices a typo. Unknown *attributes* are dropped silently, as the spec says.
- **Redaction prefers removing too much.** For example, everything from an SQL statement to the end of the message goes, because the end of a statement cannot be found reliably.

## Files

| Path (under `apps/api/`) | Responsibility |
|---|---|
| `migrations/0003_integration_credentials.sql` | Credentials and the lookup function |
| `migrations/0004_telemetry.sql` | `application_logs` and `metric_samples` |
| `src/credentials/credential-key.ts` | Create, parse and hash keys |
| `src/credentials/credential.guard.ts` | Turns the header into a verified scope |
| `src/operator/operator.ts`, `main.ts` | Operator functions and their command line |
| `src/redaction/scrub.ts`, `attributes.ts` | Text scrubbing and the attribute allowlist |
| `src/ingestion/records.ts` | Validates and normalizes records |
| `src/ingestion/ingestion.controller.ts`, `ingestion.service.ts`, `ingestion.module.ts` | Endpoints and storage |
| `src/http/api-error.ts`, `error.filter.ts`, `configure-app.ts` | Error format, safe logging and body limit |
| `scripts/smoke-ingest.mjs` (repository root) | Proof against the running stack |

---

### Task 1: Credentials and the operator command

**Files:**
- Create: `migrations/0003_integration_credentials.sql`, `src/credentials/credential-key.ts`, `src/operator/operator.ts`, `src/operator/main.ts`
- Modify: `src/database/schema.ts`, `test/isolation/fixtures.ts`, `test/isolation/protection-rules.ts`
- Test: `test/credentials/credential-key.test.ts`, `test/operator/operator.test.ts`

**Interfaces:**
- Consumes: `TenantDatabase`, `roleUrl`, `testUrls`.
- Produces:
  - `createKey(): { key: string; keyId: string; secretHash: Buffer }`
  - `parseKey(key: string): { keyId: string; secretHash: Buffer } | null`
  - `type Capability = 'logs' | 'metrics' | 'deployments'`
  - `createOrganization(tenants: TenantDatabase, name: string): Promise<string>`, returning the ID
  - `createCredential(tenants: TenantDatabase, input: { organizationId: string; service: string; environment: string; capabilities: Capability[]; expiresAt?: Date }): Promise<string>`, returning the key
  - SQL `app.find_credential(text, bytea)`

- [ ] **Step 1: Write the failing key tests**

```ts
test('creates a key that parses back to the same ID and hash', () => {
  const { key, keyId, secretHash } = createKey()
  expect(key).toMatch(/^opk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/)
  expect(parseKey(key)).toEqual({ keyId, secretHash })
  expect(secretHash).toHaveLength(32)
})
test.each(['', 'opk_', 'opk_0123456789abcdef_short', ` ${createKey().key}`, `${createKey().key}x`])(
  'refuses %j', (key) => expect(parseKey(key)).toBeNull())
```

- [ ] **Step 2: Write the failing operator and lookup tests**

They connect as the migrator (add `migrator` to `urlsFor`) and call the lookup as `opspilot_api`.

```ts
test('creates an organization, service, environment and credential', ...)
  // lookup returns exactly that organization, service, environment and ['logs', 'metrics']
test('reuses a service and environment that already exist', ...)   // two credentials, one service row
test('stores only the hash', ...)          // the row as text contains neither the key nor its secret part
test('finds nothing for a wrong secret, an expired or a revoked credential', ...) // each: 0 rows
test('neither app role can read the credentials table', ...)        // error 42501
test('the worker cannot call the lookup', ...)                      // error 42501
test('refuses an organization that does not exist', ...)            // rejects, and no service row is left
```

- [ ] **Step 3: Run them**

Run: `pnpm --filter @opspilot/api test test/credentials test/operator`
Expected: FAIL, because the modules do not exist.

- [ ] **Step 4: Write `0003_integration_credentials.sql`**

```sql
-- Lets child rows prove that an environment belongs to their service.
alter table service_environments add unique (organization_id, service_id, id);

create table integration_credentials (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  key_id text not null unique check (key_id ~ '^[0-9a-f]{16}$'),
  secret_hash bytea not null check (octet_length(secret_hash) = 32),
  capabilities text[] not null
    check (cardinality(capabilities) > 0 and capabilities <@ array['logs', 'metrics', 'deployments']),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  unique (organization_id, id),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
alter table integration_credentials enable row level security;
alter table integration_credentials force row level security;
create policy tenant_isolation on integration_credentials
  using (organization_id = app.current_org_id());

-- A credential is checked before the organization is known. Only the owner, which app.find_credential
-- runs as, can look across organizations, and only in this table.
create policy credential_lookup on integration_credentials for select to opspilot_migrator using (true);

create function app.find_credential(wanted_key_id text, wanted_hash bytea)
  returns table (organization_id uuid, service_id uuid, environment_id uuid, capabilities text[])
  language sql stable security definer set search_path = pg_catalog, pg_temp
  begin atomic
    select c.organization_id, c.service_id, c.environment_id, c.capabilities
    from public.integration_credentials c
    where c.key_id = wanted_key_id and c.secret_hash = wanted_hash
      and c.revoked_at is null and (c.expires_at is null or c.expires_at > now());
  end;
revoke execute on function app.find_credential(text, bytea) from public;
grant execute on function app.find_credential(text, bytea) to opspilot_api;
```

No app role gets table grants yet; Phase 6 adds them with the credential screens.

- [ ] **Step 5: Implement**

- `parseKey` hashes the decoded 32 secret bytes. `createKey` uses `randomBytes(8)` as hex and `randomBytes(32)` as base64url.
- `createOrganization` generates the UUID itself, because row-level security needs `app.org_id` before the insert.
- `createCredential` does all its work in one `tenants.run`, inserting the service and environment with `on conflict do nothing` and then selecting them.
- `main.ts` reads `MIGRATOR_DATABASE_URL` and offers two commands. It prints only the ID or the key on stdout. On an error it prints the message alone and exits 1.

```text
create-organization --name "Acme"
create-credential --organization <id> --service payment-service --environment production --capabilities logs,metrics [--expires-in-days 90]
```

- Add the fixture (`parents: ['service_environments']`, no grants for either role) and two `ALLOWED_EXCEPTIONS` lines with their reasons: the `credential_lookup` policy, and `opspilot_api` running `app.find_credential(text,bytea)`.

- [ ] **Step 6: Verify and commit**

Run: `pnpm db:test`, then `pnpm --filter @opspilot/api test`, `lint` and `typecheck`. Expected: all pass, including the isolation tests for the new table.

```bash
git add apps/api && git commit -m "feat(api): add ingestion credentials and an operator command"
```

---

### Task 2: Redaction

**Files:**
- Create: `src/redaction/scrub.ts`, `src/redaction/attributes.ts`
- Test: `test/redaction/scrub.test.ts`, `test/redaction/attributes.test.ts`, `test/redaction/planted-secrets.ts`

**Interfaces:**
- Produces:
  - `scrub(text: string): string`
  - `type AttributeValue = string | number | boolean`
  - `filterAttributes(input: Record<string, unknown>): Record<string, AttributeValue>`
  - `PLANTED: { name: string; text: string; secret: string }[]`: synthetic examples, reused by Tasks 4 and 5

- [ ] **Step 1: Write the failing tests**

`PLANTED` has at least one entry per row, where `secret` is the part that must disappear:

| Kind | Examples |
|---|---|
| Private key | A complete PEM block, and one cut off before its `END` line |
| Connection string | `postgresql://app:pw@db/x`, `redis://:pw@cache:6379` |
| Authorization | `Authorization: Basic …`, `Bearer …` |
| Named secret | `password=…`, `"api_key":"…"`, `client_secret: '…'`, `DB_PASSWORD=…` |
| JWT | `eyJ….eyJ….…` |
| Known tokens | AWS `AKIA…`, GitHub `ghp_…`, Stripe `sk_live_…`, Slack `xoxb-…`, Google `AIza…`, our own `opk_…` |
| Email | `jane.doe+test@example.com` |
| Card number | `4111 1111 1111 1111`, and with dashes or no separators |
| SQL | `SELECT … WHERE email = 'x'`, `insert into …`, `update … set …`, `delete from …`, over several lines |
| URL | `https://u:pw@host/a?reset=…#…`, `GET /reset?code=…` |
| Hidden by control characters | `pass\u0000word=…` |

```ts
test.each(PLANTED)('removes $name', ({ text, secret }) => {
  expect(text).toContain(secret)
  expect(scrub(`before ${text}`)).not.toContain(secret)
  expect(scrub(`before ${text}`)).toMatch(/^before /)
})
test.each(PLANTED)('scrubbing $name twice changes nothing more', ({ text }) =>
  expect(scrub(scrub(text))).toBe(scrub(text)))
test.each([
  'Unable to acquire database connection after 3000ms',
  'pool in use 98/100, waiting 41',
  'order 1234567890123 failed with status 503',      // not a card number
  'token refresh failed: upstream timeout',           // names a secret, but has none
  'Zahlung fehlgeschlagen: Zeitüberschreitung 💳',
])('keeps %j', (text) => expect(scrub(text)).toBe(text))
test('replaces IDs in URL paths', () => {
  expect(scrub('GET https://api.example.com/users/8412/orders/0193f0c2-7f4e-7c1a-9d55-0a1b2c3d4e5f?x=1'))
    .toBe('GET https://api.example.com/users/{id}/orders/{id}')
})
test('returns text that Postgres can store', () => expect(scrub('a\u0000b\ud800c')).toBe('ab\ufffdc'))
test('stays fast on hostile input', () => {
  for (const piece of ['a', 'select ', 'eyJ', 'password', '1 ', 'x.', '/', '-----BEGIN PRIVATE KEY', 'http://'])  {
    const text = piece.repeat(Math.floor(16_000 / piece.length))
    const started = performance.now()
    for (let i = 0; i < 64; i++) scrub(text)          // about one full request
    expect(performance.now() - started, piece).toBeLessThan(1000)
  }
})
```

Attributes:

```ts
test('keeps listed attributes and drops the rest', () => {
  expect(filterAttributes({
    'http.route': '/payments/{id}', 'http.response.status_code': 503, requestId: 'req_123',
    'http.request.header.authorization': 'Bearer x', 'db.query.text': 'select 1', 'user.email': 'a@b.co', custom: 1,
  })).toEqual({ 'http.route': '/payments/{id}', 'http.response.status_code': 503, requestId: 'req_123' })
})
test('scrubs listed values', ...)             // each PLANTED text in 'exception.message'
test('replaces IDs and drops the query in url.path', ...) // '/users/8412?t=x' -> '/users/{id}'
test('drops listed attributes holding an object, array or null', ...)
```

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/redaction`
Expected: FAIL, because the modules do not exist.

- [ ] **Step 3: Implement**

- `scrub` first calls `toWellFormed()` and removes control and zero-width characters except tab and newline. The patterns then run in table order, except URLs, which run right after connection strings.
- Replacements name the kind, for example `[redacted:email]`. Named secrets keep the name: `password=[redacted:secret]`.
- Use bounded quantifiers. For pairs such as `select … from`, find the first `select` and look once for a `from` after it, instead of one backtracking pattern.
- Card numbers are 14 to 19 digits that pass the Luhn check. Path segments become `{id}` when they are all digits, a UUID, or 16 or more characters containing a digit.
- `filterAttributes` loops over the allowlist, not the input, so names such as `__proto__` have no effect. The allowlist: `http.request.method`, `http.response.status_code`, `http.route`, `url.path`, `server.address`, `server.port`, `error.type`, `exception.type`, `exception.message`, `db.system.name`, `db.operation.name`, `db.client.connection.pool.name`, `db.client.connection.state`, `messaging.system`, `messaging.destination.name`, `messaging.operation.name`, `rpc.system`, `rpc.service`, `rpc.method`, `peer.service`, `service.version`, `service.instance.id`, `host.name`, `k8s.pod.name`, `k8s.namespace.name`, `cloud.region`, `logger.name`, `thread.name`, `requestId`.

- [ ] **Step 4: Verify and commit**

Run: `pnpm --filter @opspilot/api test test/redaction`, `lint` and `typecheck`. Expected: all pass.

```bash
git add apps/api && git commit -m "feat(api): redact secrets from telemetry"
```

---

### Task 3: Record validation

**Files:**
- Create: `src/ingestion/records.ts`
- Test: `test/ingestion/records.test.ts`

**Interfaces:**
- Consumes: `scrub`, `filterAttributes`, `AttributeValue`.
- Produces:
  - `interface LogRecord { timestamp: Date; severity: Severity; message: string; traceId: string | null; spanId: string | null; attributes: Record<string, AttributeValue> }`
  - `interface MetricRecord { timestamp: Date; name: string; type: 'gauge' | 'delta'; value: number; unit: string | null; attributes: Record<string, AttributeValue> }`
  - `type Parsed<T> = { record: T } | { reason: Reason }`
  - `parseLog(input: unknown, now: Date): Parsed<LogRecord>` and `parseMetric(input: unknown, now: Date): Parsed<MetricRecord>`

Accepted fields, besides `serviceId` and `environment`, which Task 4 checks:

| Field | Rule | `Reason` when broken |
|---|---|---|
| the record | An object with only known fields, at most 16,384 bytes as JSON | `invalid_record`, `unknown_field`, `record_too_large` |
| `timestamp` | RFC 3339 with `Z` or an offset, from 24 hours ago to 5 minutes ahead | `invalid_timestamp`, `timestamp_too_old`, `timestamp_in_future` |
| `attributes` | Optional object, at most 50 entries before filtering | `invalid_attributes`, `too_many_attributes` |
| `severity` | Any case: `trace`, `debug`, `info`, `notice`→`INFO`, `warn`, `warning`→`WARN`, `error`, `err`→`ERROR`, `fatal`, and `critical`, `alert`, `emergency`→`FATAL` | `invalid_severity` |
| `message` | A string that is not blank, then scrubbed | `invalid_message` |
| `traceId`, `spanId` | Optional, 32 and 16 hex characters, stored in lower case | `invalid_trace_id`, `invalid_span_id` |
| `name` | `^[A-Za-z][A-Za-z0-9_./-]{0,127}$` | `invalid_name` |
| `type` | `gauge` or `delta` | `unsupported_metric_type` |
| `value` | A finite number | `invalid_value` |
| `unit` | Optional, `^[A-Za-z0-9%{}/._^*-]{1,32}$` | `invalid_unit` |

A `name` or `unit` that `scrub` would change is rejected with that field's reason, because a redacted name is useless.

- [ ] **Step 1: Write the failing tests**

One valid log and one valid metric with their exact normalized output. Then a `test.each` with at least one case per reason above, both sides of each limit (24 hours, 5 minutes, 50 attributes, 16,384 bytes measured with multi-byte characters), every severity alias, `1e999` as a value, and `opk_…` as a metric name. No returned reason may contain input text.

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/ingestion/records.test.ts`
Expected: FAIL, because the module does not exist.

- [ ] **Step 3: Implement, verify and commit**

Run the same command, then `lint` and `typecheck`. Expected: all pass.

```bash
git add apps/api && git commit -m "feat(api): validate log and metric records"
```

---

### Task 4: Ingestion endpoints

**Files:**
- Create: `migrations/0004_telemetry.sql`, `src/credentials/credential.guard.ts`, the three `src/ingestion/ingestion.*.ts` files, the three `src/http/` files
- Modify: `src/main.ts`, `src/app.module.ts`, `src/database/database.module.ts`, `src/database/schema.ts`, `src/health/health.controller.ts`, `test/isolation/fixtures.ts`
- Test: `test/ingestion/ingestion.test.ts`, `test/http/errors.test.ts`

**Interfaces:**
- Consumes: everything Tasks 1 to 3 produce.
- Produces:
  - `POST /v1/ingestion/logs` and `/v1/ingestion/metrics`, taking `{ records: [...], serviceId?, environment? }` and answering `202 { accepted: number, rejected: { index: number, reason: Reason }[] }`
  - `class ApiError extends HttpException`, built as `new ApiError(status, code, message, details?)`
  - `configureApp(app: NestExpressApplication): void`, used by `main.ts` and the tests

- [ ] **Step 1: Write `0004_telemetry.sql`**

```sql
create table application_logs (
  id uuid primary key default uuidv7(),
  organization_id uuid not null,
  service_id uuid not null,
  environment_id uuid not null,
  timestamp timestamptz not null,
  severity text not null check (severity in ('TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  message text not null,
  trace_id text,
  span_id text,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  foreign key (organization_id, service_id, environment_id)
    references service_environments (organization_id, service_id, id)
);
create index on application_logs (organization_id, service_id, environment_id, timestamp);
```

`metric_samples` is the same, with `name text`, `type text` (`gauge` or `delta`), `value double precision` and nullable `unit text` in place of `severity`, `message`, `trace_id` and `span_id`. Both get the RLS block from the migration guide, `grant insert` to `opspilot_api` and `grant select` to `opspilot_worker`.

- [ ] **Step 2: Write the failing endpoint tests**

They use the real app with `configureApp`, credentials from Task 1's operator functions, and an admin connection to look at the rows.

```ts
test('stores logs under the credential’s organization, service and environment', ...)
test('stores metrics', ...)
test('stores good records and reports bad ones by index', ...)
  // three records, the middle one invalid: 202 { accepted: 2, rejected: [{ index: 1, reason: 'invalid_severity' }] }
test('keeps simultaneous organizations apart', ...)        // 20 batches from A and B at once
test.each(['missing', 'malformed', 'unknown', 'wrong secret', 'expired', 'revoked'])(
  'answers 401 invalid_credential when the credential is %s', ...)   // six identical bodies
test('answers 403 missing_capability for metrics with a logs-only credential', ...)
test.each(['the envelope', 'a record'])('refuses a different serviceId or environment in %s', ...)
  // 403 scope_mismatch, nothing stored; matching values are accepted
test.each(['the envelope', 'a record'])('refuses organizationId in %s', ...) // 400 organization_not_allowed, even its own
test.each([[], {}, { records: 'x' }, { records: [] }, { records: [], extra: 1 }])('answers 400 invalid_body for %j', ...)
test('accepts 500 records and refuses 501', ...)           // 400 too_many_records, nothing stored
test('accepts almost 1 MB and refuses more', ...)          // 413 body_too_large; also for a small gzip that expands past it
test('stores a record containing \\u0000 and a lone surrogate', ...)
```

The phase goal:

```ts
test('planted secrets are nowhere', async () => {
  // Every PLANTED text goes in as a log message, as 'exception.message', and in a dropped attribute.
  // Its secret also goes in as a traceId and an unknown field name. The known tokens, which can be
  // recognized without their surroundings, also go in as a metric name and a unit.
  // Then: a body that is broken JSON containing a secret, and a request with a wrong key.
  // For every table in `public`, `select t::text from <table> t` as admin contains no secret.
  // Everything captured from stdout and stderr, and every response body, contains no secret and no credential.
})
```

`test/http/errors.test.ts`: an unexpected error answers `500 internal_error`, and the log has its code, method and route pattern but not its message. An unknown path answers `404 not_found` in the error format. Existing health tests stay unchanged and pass.

- [ ] **Step 3: Run them**

Run: `pnpm db:test`, then `pnpm --filter @opspilot/api test test/ingestion test/http`
Expected: FAIL with `404`, because the routes do not exist.

- [ ] **Step 4: Implement**

- **Guard:** reads `Authorization: Bearer <key>`, calls `parseKey` and `app.find_credential`, and attaches `{ organizationId, serviceId, environmentId, capabilities }` to the request. Each route declares the capability it needs. The secret itself never reaches the database.
- **Service:** checks `organizationId` first, then `serviceId` in memory. In one `tenants.run` it compares a declared `environment` with the stored name and inserts all good records with one statement. It parses records before opening the transaction. With no good records it still answers `202` with `accepted: 0`.
- **Error filter:** global. It passes `ApiError` and our own health response through unchanged. NestJS's built-in exceptions carry `statusCode` in their body, and are replaced by a fixed code and message for that status. Body-parser errors are matched by status (`400 invalid_body`, `413 body_too_large`). Everything else is `500 internal_error`, logged with `errorCode` only.
- **`configureApp`:** `useBodyParser('json', { limit: 1_048_576 })`.
- **Timeouts:** the pool gets `statement_timeout: 5000`, so that Postgres itself stops the work, and `query_timeout: 6000`. The readiness query passes its own `query_timeout` of 1000. `pg` supports this per query, but its types do not list it, so build the config as a variable.

- [ ] **Step 5: Verify that the tests notice a leak**

Temporarily make `scrub` return its input and run the phase-goal test. Expected: FAIL. Then log the raw error message in the filter. Expected: FAIL. Undo both.

- [ ] **Step 6: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps/api && git commit -m "feat(api): accept logs and metrics"
```

---

### Task 5: Proof on the running stack

**Files:**
- Create: `scripts/smoke-ingest.mjs`, `docs/sending-telemetry.md`
- Modify: `docker-compose.yml`, `package.json`, `README.md`, `docs/TRACKER.md`

- [ ] **Step 1: Add the operator service**

Compose service `operator`, profile `tools`: image `opspilot-api`, `pull_policy: never`, entrypoint `["node", "dist/operator/main.js"]`, only `MIGRATOR_DATABASE_URL` in its environment, and the same `depends_on` as `api`. Root script: `"operator": "docker compose run --rm operator"`.

- [ ] **Step 2: Write `smoke-ingest.mjs`** (root script `smoke:ingest`)

1. Create an organization and a `logs,metrics` credential through the operator command.
2. Send one log batch and one metric batch with freshly generated random secrets in several of the Task 2 forms, plus one malformed body.
3. Check that the rows are stored under that organization.
4. Search a full `pg_dump` and the logs of the `api`, `ai-engine` and `postgres` containers for each secret and for the credential's secret part.
5. Delete the rows of the organization it created, by ID and in child-first order, even after a failure.

It prints `PASS` or `FAIL` per check, never a secret, and exits 1 on any failure.

- [ ] **Step 3: Run it against the existing development data**

Run: `pnpm stack:up`, `pnpm smoke`, then `pnpm smoke:ingest`.
Expected: migrations `0003` and `0004` applied, then only `PASS` lines, and row counts for other organizations unchanged.

- [ ] **Step 4: Write the documentation**

`docs/sending-telemetry.md`: creating a credential, one `curl` example each for logs and metrics, all limits, reasons, error codes and allowed attributes. It says plainly that scrubbing cannot catch everything, so senders must filter at the source, and that repeats are stored twice until Phase 7. README gets the two new commands.

- [ ] **Step 5: Verify, commit, review, then mark the phase**

Run: `pnpm check`, `pnpm smoke` and `pnpm smoke:ingest`. Expected: all pass.

```bash
git add . && git status --short   # confirm no .env file is staged
git commit -m "feat: prove ingestion on the running stack"
```

After the final review and its fixes, set Phase 3 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- **Phase 6:** creating, listing and revoking credentials through the API.
- **Phase 7:** deployments, `POST /v1/integrations/test`, `eventId` and `duplicates`, quotas and `429`, the 1,000-series limit, `ingestion_rejections`, extra attributes per service with the fixed deny list, partitions and the 14-day cleanup.
- Structured JSON logs with request IDs arrive when there is a flow to trace (Phase 4).
