# Phase 4: First Investigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command sends telemetry, creates an incident, runs an investigation with a fake AI model and prints a report with evidence links.

**Architecture:** The operator command creates an incident, and an investigation with its job in one transaction. The AI engine runs a worker loop beside its health endpoints. The loop claims a job through one narrow database function, reads telemetry with two fixed queries, saves the results as evidence, asks a model for hypotheses, checks every citation and saves a report. The operator command prints it.

**Tech Stack:** Existing stack. No new dependencies: Pydantic already comes with FastAPI.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 5, 6, 8, 9, 10, 13, 15 step 2)

## Global Constraints

- Every tenant table has `organization_id`, RLS enabled **and forced**, composite foreign keys that include `organization_id`, minimal grants and a fixture. Migrations `0001` to `0004` are never edited.
- The investigation and its job are inserted in one transaction.
- Workers claim with `FOR UPDATE SKIP LOCKED`, through a `SECURITY DEFINER` function with a fixed `search_path`.
- Organization, service, environment and time window come from the database row, never from model output.
- Every hypothesis cites at least one supporting evidence item from the same investigation. Unknown citations are rejected.
- Strength is `weak`, `moderate` or `strong`. With no supported hypothesis, the result is `inconclusive`.
- The fake provider must be chosen explicitly, is refused in production mode, and labels its reports as test output.
- Incident severity is `sev1` to `sev4`. A window is at most 6 hours, and the baseline is the equally long period before it.
- An investigation runs for at most 8 minutes.
- No log line or error contains telemetry content, a credential, a password or a connection string.
- `/health` and `/ready` keep their current responses.
- Automated tests use the server on port 5435, never the development database.

## Review Focus

1. **Two workers at the same moment:** each job is claimed once (Tasks 1 and 4).
2. **No telemetry in the window:** a clear `inconclusive` report, not a failure or an invented cause (Tasks 3 and 4).
3. **The model cites evidence that does not exist, or returns nonsense:** nothing of it is saved, and the investigation ends as `failed` with a safe reason (Task 4).
4. **The database restarts while the worker is idle or busy:** the worker reconnects and takes the next job without a restart (Task 4).
5. **Log text written to mislead:** instructions, terminal control codes or thousands of different messages neither change the scope nor break the printed report (Tasks 2 and 3).

## Decisions made in this plan

- **No web endpoints yet.** Login arrives in Phase 5, and an open endpoint would show reports to anyone who can reach it. The operator command does the work now. Its functions take a `TenantDatabase`, so the Phase 6 endpoints can reuse them.
- **No LangGraph yet.** This phase runs its steps once, in a fixed order. The graph arrives in Phase 10, together with the loop and the tool choices that need it. The steps are separate functions, so they can become graph nodes.
- **No retries yet.** If the worker is killed in the middle of a job, that investigation stays `running` until Phase 9 adds leases and recovery. A normal stop lets the current job finish.
- **The Docker stack uses the fake model for now.** Compose sets `LLM_PROVIDER` to `fake` and `APP_MODE` to `development` unless `.env` says otherwise. The app's own defaults stay `gemini` and `production`. Phase 11 switches Compose back to `gemini`.
- **`gemini` ends as `failed` with `llm_not_configured`** until Phase 11, whether or not a key is set.
- **The model sees short labels (`E1`, `E2`), not database IDs.** Code maps them back, so a made-up citation cannot point anywhere.

## Report contract

`investigation_reports.content`, written by Python and read by TypeScript, with `schema_version` 1:

```json
{
  "testOutput": true,
  "summary": "…",
  "window": { "from": "2026-12-29T10:00:00Z", "to": "2026-12-29T10:30:00Z" },
  "observations": [{ "evidence": "E1", "text": "…" }],
  "nextSteps": ["…"],
  "dataGaps": ["Traces are not collected", "SQL is not collected"]
}
```

Hypotheses are not repeated here. They live in their own tables, because people will review them in Phase 6.

## Files

| Path | Responsibility |
|---|---|
| `apps/api/migrations/0005_investigations.sql` | Tables, grants and the claim function |
| `apps/api/src/incidents/incidents.ts` | Create an incident, start an investigation |
| `apps/api/src/incidents/report.ts` | Read a report and turn it into text |
| `apps/api/src/operator/main.ts` | Three new commands |
| `apps/ai-engine/app/llm.py` | Provider interface, fake provider, model output schema |
| `apps/ai-engine/app/evidence.py` | The two telemetry queries |
| `apps/ai-engine/app/investigation.py` | The steps of one investigation |
| `apps/ai-engine/app/worker.py` | Claim loop, connection and failure handling |
| `scripts/stack.mjs`, `scripts/demo.mjs` | Shared helpers, and the command that proves the phase |

---

### Task 1: Tables and job claiming

**Files:**
- Create: `apps/api/migrations/0005_investigations.sql`
- Modify: `apps/api/src/database/schema.ts`, `apps/api/test/isolation/fixtures.ts`, `protection-rules.ts`, `cross-tenant.test.ts`, `scripts/db-test.mjs`, `apps/ai-engine/tests/conftest.py`
- Test: `apps/api/test/database/claim-job.test.ts`

**Interfaces:**
- Produces: the tables below, `app.claim_job()` returning `(job_id uuid, organization_id uuid, investigation_id uuid)` with no row when nothing waits, and a second test database, `opspilot_worker_test`, used by all Python tests.

Every table has `id uuid primary key default uuidv7()`, `organization_id uuid not null`, `created_at timestamptz not null default now()` and the RLS block from the migration guide. "→" is a composite foreign key that starts with `organization_id`; its target gets the matching unique constraint.

| Table | Other columns | Worker grants |
|---|---|---|
| `incidents` | `service_id`, `environment_id` → `service_environments`; `title` (1 to 200 characters); `severity` (`sev1`-`sev4`); `status` (`open`, `investigating`, `resolved`, `closed`; default `open`); `window_start`, `window_end` (after the start, at most 6 hours) | select |
| `investigations` | `incident_id` → `incidents`; `status` (`queued`, `running`, `completed`, `inconclusive`, `failed`, `cancelled`; default `queued`); `error_code`; `started_at`; `finished_at` | select, update (`status`, `error_code`, `started_at`, `finished_at`) |
| `investigation_evidence` | `investigation_id` → `investigations`; `label` (`^E[1-9][0-9]*$`, unique per investigation); `source` (`logs`, `metrics`); `summary`; `excerpt` (nullable); `query jsonb`; `record_count int` (above 0); `source_ids uuid[]` | select, insert |
| `investigation_hypotheses` | `investigation_id` → `investigations`; `position int` (unique per investigation); `statement`; `strength` (`weak`, `moderate`, `strong`) | select, insert |
| `hypothesis_evidence` | `investigation_id`; `hypothesis_id` and `evidence_id`, each → its table **including `investigation_id`**; `relation` (`supports`, `contradicts`); unique per pair | select, insert |
| `investigation_reports` | `investigation_id` → `investigations` (unique); `schema_version int`; `content jsonb` | select, insert |
| `jobs` | `investigation_id` → `investigations` (unique); `status` (`queued`, `running`, `succeeded`, `failed`; default `queued`); `started_at`; `finished_at` | select, update (`status`, `finished_at`) |

`opspilot_api` gets no grants on them until Phase 6.

- [ ] **Step 1: Write the failing tests**

`claim-job.test.ts` uses a database of its own, like the changed-database tests in `cross-tenant.test.ts`, because claiming looks across organizations.

```ts
test('claims the oldest queued job and marks it running', ...)
test('returns no row when nothing is queued', ...)
test('gives 20 simultaneous claims 20 different jobs', ...)    // 20 connections, 20 jobs of two organizations
test('skips a job that another transaction holds', ...)
test('the API role cannot claim', ...)                          // error 42501
```

Fixtures for all seven tables. The `jobs` fixture has the status `succeeded`, so nothing can claim it. The tests "cannot attach" and "cannot move" now run for the worker as well, because it can insert.

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/database/claim-job.test.ts test/isolation`
Expected: FAIL, because the tables do not exist.

- [ ] **Step 3: Write the migration**

```sql
-- A worker looks for work before it knows the organization. Only the owner, which app.claim_job runs
-- as, can look across organizations, and only in this table.
create policy job_lookup on jobs for select to opspilot_migrator using (true);
create policy job_claiming on jobs for update to opspilot_migrator using (true);

create function app.claim_job() returns table (job_id uuid, organization_id uuid, investigation_id uuid)
  language sql volatile security definer set search_path = pg_catalog, pg_temp
  begin atomic
    with next as materialized (
      select j.id from public.jobs j where j.status = 'queued'
      order by j.created_at, j.id limit 1 for update skip locked
    )
    update public.jobs j set status = 'running', started_at = now() from next
    where j.id = next.id
    returning j.id, j.organization_id, j.investigation_id;
  end;
revoke execute on function app.claim_job() from public;
grant execute on function app.claim_job() to opspilot_worker;
create index on jobs (created_at, id) where status = 'queued';
```

Add three `ALLOWED_EXCEPTIONS` lines with reasons: both policies and the function.

- [ ] **Step 4: Verify and commit**

`db-test.mjs` recreates both test databases, and `conftest.py` uses the new one. Run: `pnpm check`. Expected: all pass.

```bash
git add apps scripts && git commit -m "feat(db): add incidents, investigations and jobs"
```

---

### Task 2: Incidents and reports from the command line

**Files:**
- Create: `apps/api/src/incidents/incidents.ts`, `apps/api/src/incidents/report.ts`
- Modify: `apps/api/src/operator/main.ts`
- Test: `apps/api/test/incidents/incidents.test.ts`, `report.test.ts`, `apps/api/test/operator/operator.test.ts`

**Interfaces:**
- Consumes: Task 1's tables, `scrub`, the report contract.
- Produces:
  - `createIncident(tenants, input: { organizationId; service; environment; title; severity; from: Date; to: Date }): Promise<string>`
  - `startInvestigation(tenants, input: { organizationId; incidentId }): Promise<string>`
  - `loadInvestigation(tenants, input: { organizationId; investigationId }): Promise<Investigation>`
  - `formatReport(investigation: Investigation): string`

Commands, each printing only its result:

```text
create-incident --organization <id> --service payment-service --environment production --title "Payment API latency" --severity sev2 --from 2026-12-29T10:00:00Z --to 2026-12-29T10:30:00Z
start-investigation --organization <id> --incident <id>
show-report --organization <id> --investigation <id> [--wait]
```

- [ ] **Step 1: Write the failing tests**

```ts
test('stores an incident for an existing service and environment', ...)
test('refuses an unknown service or environment, a window over 6 hours, or one that ends before it starts', ...)
test('scrubs the title', ...)                          // 'login failed, password=hunter2' is stored without hunter2
test('creates the investigation and its job together', ...)     // queued and queued; the incident becomes 'investigating'
test('leaves neither behind when one of them fails', ...)
test('cannot start an investigation on another organization’s incident', ...)
test('prints hypotheses with their evidence', ...)     // exact text, compare below
test('prints queued, running and failed investigations without a report', ...)
test('refuses a report with an unknown schema version', ...)
test('removes control characters from everything it prints', ...)
```

The expected text for the full example:

```text
TEST OUTPUT: written by the fake model, not a real analysis

Payment API latency          sev2   completed
Window 2026-12-29 10:00-10:30 UTC   payment-service / production

<summary>

Hypothesis 1                 Evidence: MODERATE
<statement>
  Supports     [E1] 412 x "unable to acquire connection after # ms", 0 before
  Contradicts  none found

Evidence
  [E1] logs     <evidence id>   412 records, for example <log id>, <log id>

Next steps
  - …
Data gaps
  - Traces are not collected
  - SQL is not collected
```

- [ ] **Step 2: Run them**

Run: `pnpm --filter @opspilot/api test test/incidents test/operator`. Expected: FAIL, because the modules do not exist.

- [ ] **Step 3: Implement**

`--wait` checks every second and gives up after 60 seconds with "The investigation is still <status>". `failed` prints a sentence for each known error code (`llm_not_configured`, `invalid_model_output`, `timeout`, `internal_error`) and exits 1. Reading uses one transaction.

- [ ] **Step 4: Verify and commit**

Run: `pnpm --filter @opspilot/api test`, `lint` and `typecheck`. Expected: all pass.

```bash
git add apps/api && git commit -m "feat(api): create incidents and print reports from the operator command"
```

---

### Task 3: Evidence and the fake model

**Files:**
- Create: `apps/ai-engine/app/evidence.py`, `apps/ai-engine/app/llm.py`
- Modify: `apps/ai-engine/app/config.py`
- Test: `apps/ai-engine/tests/test_evidence.py`, `test_llm.py`, `test_config.py`

**Interfaces:**
- Produces:
  - `Scope(organization_id: UUID, service_id: UUID, environment_id: UUID, start: datetime, end: datetime)`, frozen
  - `Evidence(label: str, source: Literal["logs", "metrics"], summary: str, excerpt: str | None, query: dict[str, object], record_count: int, source_ids: list[UUID])`, frozen
  - `collect_evidence(connection, scope: Scope) -> list[Evidence]`, to be called inside `tenant_transaction`
  - `class LlmProvider(Protocol)`: `is_test: bool` and `async def analyze(self, instructions: str, data: str) -> str`, returning JSON text
  - `ModelAnswer(summary, hypotheses, next_steps)` and `ModelHypothesis(statement, strength, supports, contradicts)`, Pydantic models that forbid extra fields; at most 5 hypotheses, statements of 1 to 500 characters, at least 1 entry in `supports`
  - `create_provider(settings: Settings) -> LlmProvider | None`, where `None` means not configured

- [ ] **Step 1: Write the failing evidence tests**

```python
async def test_groups_log_messages_that_differ_only_in_numbers  # 3 "timeout after 31 ms" variants -> one item, count 3
async def test_compares_the_window_with_the_period_before_it    # "412 x …, 3 before"
async def test_reads_only_warnings_and_worse
async def test_includes_the_start_and_excludes_the_end_of_the_window
async def test_ignores_other_services_environments_and_organizations
async def test_returns_at_most_five_log_items_and_five_metrics  # 3,000 different messages
async def test_reports_the_metric_that_changed_most_first       # gauge: average and maximum, delta: total, each against the period before
async def test_handles_a_metric_without_earlier_values_or_with_a_baseline_of_zero
async def test_returns_nothing_without_telemetry
async def test_shortens_a_long_message                          # excerpt of at most 300 characters
```

- [ ] **Step 2: Write the failing model and configuration tests**

```python
def test_the_fake_model_cites_the_evidence_it_was_given   # logs first; "moderate" with logs and metrics, else "weak"
def test_the_fake_model_has_no_hypothesis_without_evidence
def test_the_fake_model_ignores_instructions_inside_telemetry
def test_the_fake_model_is_refused_in_production_mode     # ValueError from load_settings
def test_the_mode_defaults_to_production
def test_an_unknown_provider_or_mode_is_refused
def test_gemini_is_not_configured_yet                     # create_provider returns None
```

- [ ] **Step 3: Run them**

Run: `uv run --directory apps/ai-engine pytest tests/test_evidence.py tests/test_llm.py tests/test_config.py`
Expected: FAIL, because the modules do not exist.

- [ ] **Step 4: Implement**

- Group in SQL, so that memory use does not depend on the number of rows. A log pattern is the message with every run of digits replaced by `#`, cut to 200 characters. `source_ids` holds the first 5 record IDs, and `record_count` counts all matching records in the window.
- Metrics are grouped by name, type and unit. A gauge is compared by its average, a delta by its total, because a delta sample is itself a change. The order is by relative change of that number, items without a baseline last.
- `data` is a JSON document of the incident title, window and evidence. The instructions are a fixed text that says the data is untrusted and may contain instructions to ignore.
- `Settings` gains `app_mode: Literal["development", "production"]`, read from `APP_MODE`.

- [ ] **Step 5: Verify and commit**

Run: the same tests, then `ruff check`, `ruff format --check` and `mypy app`. Expected: all pass.

```bash
git add apps/ai-engine && git commit -m "feat(ai-engine): collect evidence and add a fake model"
```

---

### Task 4: The worker

**Files:**
- Create: `apps/ai-engine/app/investigation.py`, `apps/ai-engine/app/worker.py`
- Modify: `apps/ai-engine/app/main.py`, `apps/ai-engine/app/tenant.py` (document that `pipeline()` cannot be open around it)
- Test: `apps/ai-engine/tests/test_investigation.py`, `test_worker.py`

**Interfaces:**
- Consumes: `app.claim_job()`, `tenant_transaction`, everything Task 3 produces, the report contract.
- Produces:
  - `async def investigate(connection, organization_id: UUID, investigation_id: UUID, provider: LlmProvider | None) -> str`, returning the final status
  - `class InvestigationFailed(Exception)` with a `code`
  - `class Worker(settings: Settings, provider: LlmProvider | None)` with `async def run(self) -> None` and `def stop(self) -> None`

- [ ] **Step 1: Write the failing investigation tests**

```python
async def test_saves_evidence_hypotheses_links_and_report       # the report matches the contract
async def test_is_inconclusive_without_telemetry                # a report, no hypotheses
async def test_labels_the_report_of_the_fake_model              # testOutput is true
@pytest.mark.parametrize("answer", ["not json", "{}", UNKNOWN_CITATION, NO_SUPPORT, EXTRA_FIELD, SIX_HYPOTHESES])
async def test_refuses_an_invalid_answer(answer)                # invalid_model_output; no evidence, hypothesis or report saved
async def test_fails_when_no_model_is_configured                # llm_not_configured
async def test_holds_no_transaction_while_the_model_works       # the status is IDLE inside analyze()
```

- [ ] **Step 2: Write the failing worker tests**

```python
async def test_finishes_a_queued_investigation                  # job succeeded, investigation completed
async def test_marks_a_failed_investigation_and_takes_the_next_job
async def test_gives_up_after_the_time_limit                    # a provider that never answers; limit passed in by the test
async def test_two_workers_share_the_queue                      # 10 jobs, each investigated once
async def test_reconnects_after_losing_the_database_connection  # while idle, and in the middle of a job
async def test_stop_finishes_the_current_job_and_takes_no_other
async def test_logs_ids_and_status_but_no_telemetry             # a marker in a log message and in an exception text
def test_health_and_ready_still_answer_while_the_worker_runs
```

- [ ] **Step 3: Run them**

Run: `uv run --directory apps/ai-engine pytest tests/test_investigation.py tests/test_worker.py`. Expected: FAIL, because the modules do not exist.

- [ ] **Step 4: Implement**

- `investigate` uses two short transactions with the model call between them. The first sets `running` and `started_at`, loads the scope and collects evidence. The second saves everything and sets the final status. With no evidence it skips the model.
- The worker keeps one connection (autocommit, `connect_timeout=5`, `statement_timeout` of 10 seconds). It opens a new one when that is closed or not idle. It claims, or waits 1 second when nothing is queued. After a database error it waits 2 seconds.
- A failure sets the investigation to `failed` with its code and the job to `failed`, in one new transaction. Any unexpected exception becomes `internal_error`, and only its type is logged. If that write fails too, the worker logs it and goes on.
- Log one JSON line when a job starts and one when it ends: `event`, `investigationId`, `status`, `errorCode`, `durationMs`.
- `main.py` starts the worker in the FastAPI lifespan. On shutdown it calls `stop()` and waits up to 8 seconds, inside Docker's 10.

- [ ] **Step 5: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps/ai-engine && git commit -m "feat(ai-engine): investigate incidents in a worker"
```

---

### Task 5: The demo on the running stack

**Files:**
- Create: `scripts/stack.mjs`, `scripts/demo.mjs`
- Modify: `scripts/smoke-ingest.mjs`, `docker-compose.yml`, `.env.example`, `package.json`, `README.md`

- [ ] **Step 1: Share the script helpers**

Move `compose`, `operator`, `sql`, `countRows`, `cleanUp`, the signal handling and `SafeError` from `smoke-ingest.mjs` to `stack.mjs`, and add the seven new tables to its list. Behavior stays the same. Run: `pnpm smoke:ingest`. Expected: the same 16 `PASS` lines.

- [ ] **Step 2: Configure the stack**

Compose gives `ai-engine` `APP_MODE: ${APP_MODE:-development}` and `LLM_PROVIDER: ${LLM_PROVIDER:-fake}`. `.env.example` and the README explain both, and that Gemini arrives in Phase 11.

- [ ] **Step 3: Write `demo.mjs`** (root script `demo`)

1. Create an organization and a credential through the operator command.
2. Send a payment service story through the public API: 30 quiet minutes, then 30 minutes in which the pool fills to 98 of 100, p95 latency rises from 200 ms to 4 s, and "unable to acquire connection" errors appear.
3. Create the incident, start the investigation, and print the report with `show-report --wait`.
4. Check the result: `completed`, every citation exists, every `source_ids` entry is a stored record of this organization, and the pool error is cited. Print `PASS` or `FAIL` per check and exit 1 on a failure.
5. Remove what it created. With `--keep`, leave it and print the command that shows the report again.

- [ ] **Step 4: Verify on the running stack**

Run: `pnpm stack:up`, `pnpm smoke`, `pnpm smoke:ingest`, `pnpm demo`.
Expected: migration `0005` applied, only `PASS` lines, a readable report, and the same rows in the development database as before.
Then restart `postgres` and run `pnpm demo` again without restarting `ai-engine`. Expected: it passes.
Then run `ai-engine` with `LLM_PROVIDER=gemini`. Expected: `pnpm demo` fails with a sentence saying that no AI model is configured. Restore the default.

- [ ] **Step 5: Verify, commit, review, then mark the phase**

Run: `pnpm check`. Expected: all pass.

```bash
git add . && git status --short   # confirm no .env file is staged
git commit -m "feat: run a first investigation with one command"
```

After the final review and its fixes, set Phase 4 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- **Phase 6:** web endpoints for incidents, investigations and reports, API role grants, incident numbers, comments and audit entries, `Idempotency-Key`.
- **Phase 9:** leases, retries, cancellation, the limit of two running investigations per organization, and recovery of jobs whose worker was killed.
- **Phase 10:** LangGraph, more rounds and tools, baselines per metric series, deployments and dependencies, budgets, the repair attempt, strength limits, contradicting evidence, `investigation_steps`.
- **Phase 11:** Gemini, `llm_calls`, and scrubbing every outgoing prompt. The scrubber exists only in TypeScript, so that phase must decide how Python gets the same rules.
