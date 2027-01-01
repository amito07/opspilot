# Phase 9: Reliable Jobs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. The native approach, as in Phases 7 and 8, unless the user chooses another. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An investigation always ends: it survives a killed AI engine and short failures, a person can cancel it, and it never produces two results.

**Architecture:** A worker holds a job only on a lease of 60 seconds, which a second database connection keeps renewing. When the lease runs out, any worker may take the job over. Each claim has a new random token, and every write of a worker requires it, so a worker that lost its job can change nothing. Cancelling ends the investigation in the database at once, and the worker learns it from its next renewal. No queue service and no new dependency.

**Tech Stack:** What the repository has: PostgreSQL 18, psycopg 3 and asyncio in the AI engine, NestJS and Kysely in the API.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`, section 8

## Decisions to check

1. **Cancelling works at once.** The design sets a flag that the worker checks. Here the investigation is `cancelled` as soon as the API answers, even if the AI engine is off. The worker notices within 10 seconds, stops the model call and saves nothing.
2. **The lease is renewed every 10 seconds, not every 20,** because that is also how quickly a cancelled model call stops. The lease itself stays at 60 seconds, as designed, so **after a crash it takes up to a minute until the investigation goes on.**
3. **Waiting times between the three attempts are 5 and 20 seconds.** With Ollama switched off, the final failure therefore appears after about half a minute instead of at once. In the meantime the investigation is `queued` again and its `errorCode` already says why.
4. **Not everything is tried again.** A missing model needs a person. An investigation that took too long would take as long again, up to 8 minutes each time. Both fail at once. Everything else gets three attempts, also an invalid answer, because the model answers differently each time.
5. **A normal restart costs no attempt.** An AI engine that is told to stop gives its unfinished job back, and the next one takes it within a second or two. Only crashes and failures count.
6. **Investigations that are stuck today run again after the upgrade.** The migration treats a job left `running` as one whose worker was lost.
7. **One AI engine still does one investigation at a time.** The limit of two for each organization, from the design, matters as soon as a second engine runs. One graphics card answers one question at a time, so more at once would not be faster.

## Global Constraints

- New migration `0020`. Never edit `0001` to `0019`.
- Lease 60 seconds, renewed every 10. A worker that cannot renew stops its work 45 seconds after the last success, before anyone else can take over.
- At most 3 attempts, and at most 2 running investigations for each organization.
- All times come from the database's clock. The worker uses its own clock only to measure how long something takes.
- An evidence item, a hypothesis, a report and the `investigation.finished` entry are saved in one transaction, or not at all.
- Lock order everywhere: the investigation first, then its job. Only the claim locks a job alone, and it skips locked ones.
- The API still cannot choose a status. It cancels through one database function that does only that.
- Logs hold IDs, codes, counts and types of errors, never telemetry, titles or error texts.
- Every new route goes into `ROUTES`, and every change by a person into the table in `audit.test.ts`.
- Tests use the server on port 5435. The development database is the user's data: remove only what these scripts created.
- Per task, run only the named tests. The full `pnpm check`, the smoke tests and one independent review come at the end.
- If something outside this plan turns out to be big, stop and ask. Ask before merging. Never push.

## Review Focus

1. A worker is paused for longer than its lease, for example because the computer slept, and then goes on: another one has finished the job, and there is one report and one audit entry. (Task 1)
2. Somebody cancels at the same moment as the result is saved: either the report or the cancellation wins, never both, and the person's answer says which. (Task 4)
3. An investigation that always kills its worker: it ends as `failed` after three attempts and does not block the others. (Task 1)
4. The database restarts during a model call: the investigation still ends, and nobody has to do anything. (Tasks 1 and 2)
5. Two starts with one key at the same moment, and two workers asking for a job at the same moment: one investigation, done once. (Task 1)

## Files

| File | Responsibility |
|---|---|
| `apps/api/migrations/0020_job_leases.sql` | Columns, claiming with a lease, cancelling |
| `apps/ai-engine/app/job.py` | A claimed job, and its writes: renew, give back, try again |
| `apps/ai-engine/app/lease.py` | Runs work while it keeps the lease |
| `apps/ai-engine/app/worker.py`, `investigation.py`, `main.py` | Use them |
| `apps/api/src/incidents/investigations.controller.ts`, `investigations.service.ts` | `POST /v1/investigations/:id/cancel` |
| `scripts/smoke-jobs.mjs` | `pnpm smoke:jobs` |

---

### Task 1: Leases, and recovery after a crash

**Files:**
- Create: `migrations/0020_job_leases.sql`, `app/job.py`, `app/lease.py`, `apps/ai-engine/tests/test_lease.py`, `apps/api/test/database/job-claiming.test.ts`
- Modify: `app/worker.py`, `app/investigation.py`, `tests/conftest.py`, `tests/test_worker.py`, `tests/test_investigation.py`, `apps/api/src/database/schema.ts`, `apps/api/src/incidents/report.ts`, `apps/api/test/incidents/investigation-routes.test.ts`

**Interfaces:**
- `jobs` gains `attempts int not null default 0`, `run_after timestamptz not null default now()`, `lease_token uuid` and `lease_expires_at timestamptz`. Both lease columns are set exactly while the status is `running`, by a check. `status` may also be `cancelled`. Jobs that are `running` today get a token, an expired lease and `attempts = 1`.
- `app.claim_job() returns table (organization_id, investigation_id, lease_token, attempt)`. It takes the oldest job that is `queued` with `run_after` in the past, or `running` with an expired lease, and skips organizations that have two running jobs with a valid lease. It sets a new token, a lease of 60 seconds and `attempts + 1`. An advisory transaction lock makes claims go one after another, so that two at once cannot both count one running job.
- `job.py`:

```python
@dataclass(frozen=True)
class Job:
    organization_id: UUID
    investigation_id: UUID
    lease_token: UUID
    attempt: int  # from 1

class LeaseLost(Exception): ...

async def claim_job(connection) -> Job | None
async def renew_lease(connection, job: Job) -> bool  # False if it is no longer this worker's
```

- `lease.py`: `async def hold_lease(job, connect, work, *, renew_seconds=10, give_up_seconds=45)`. It runs `work` and renews on a connection of its own. It cancels the work and raises `LeaseLost` when a renewal returns `False`, or when none has succeeded for `give_up_seconds`. A failed renewal is tried again after a second.
- `investigate(connection, job, provider)` and `fail_investigation(connection, job, error_code)` take the job. Their writes to `investigations` and `jobs` require the token and otherwise raise `LeaseLost`.

**Recovery.** `_start` also accepts an investigation that is already `running`, if the token is right, and keeps its first `started_at`. A claim with `attempt` above 3 does no work: the worker ends the investigation with the new code `worker_lost`. Its sentence is `The investigation failed because the AI engine stopped three times while working on it.`

- [ ] **Step 1: Write the failing tests.**

  `job-claiming.test.ts`, as the worker's role:
  - takes the oldest first; not one with `run_after` in the future; not one with a valid lease; one with an expired lease, with another token and one attempt more
  - with two running jobs of an organization, takes no third, but takes one of another organization; an expired one does not count
  - ten claims at once for an organization with five jobs give exactly two (Review Focus 5)
  - the worker's role cannot read another organization's job after the claim

  `test_lease.py`: returns the work's result; renews while it runs; ends the work within a second after a renewal that returns `False`; goes on after one failed renewal; gives up when the database is silent, before the lease has run out.

  `test_worker.py` and `test_investigation.py`:
  - a worker whose task is killed without clean-up: a second one finishes the investigation once the lease has expired, with one report and one audit entry
  - a worker that goes on after losing its lease saves nothing and adds no audit entry, both before and after the other one has finished (Review Focus 1)
  - a job on its fourth claim ends as `failed` with `worker_lost`, and the next job is done (Review Focus 3)
  - two requests at once with one `Idempotency-Key` start one investigation, in `investigation-routes.test.ts`
- [ ] **Step 2: Run them.** Expected: FAIL, the columns are missing.
- [ ] **Step 3: Implement.** `test_a_cancelled_worker_ends_and_leaves_the_investigation_running` changes in Task 3.
- [ ] **Step 4: Run** `pnpm db:test`, then `uv run --directory apps/ai-engine pytest` and `pnpm --filter @opspilot/api exec vitest run test/database test/incidents test/isolation`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: take over an investigation whose worker was lost`.

---

### Task 2: Try again after a failure

**Files:** modify `app/job.py`, `app/worker.py`, `app/investigation.py`, `tests/test_worker.py`, `apps/api/src/incidents/report.ts`, `apps/api/test/incidents/report.test.ts`

**Interfaces:**
- `async def retry_later(connection, job: Job, error_code: str, delay_seconds: float) -> None` sets the job and the investigation back to `queued`, clears the lease, sets `run_after` and keeps the code in `investigations.error_code`.
- `Worker(..., retry_delays=(5, 20))`. Codes that are never tried again: `llm_model_missing`, `timeout`, `worker_lost`.

A successful or cancelled investigation has no `error_code`. The next attempt clears it when it starts. No audit entry is written for a failed attempt, only for the end. The log line `investigation_finished` becomes `attempt_finished` with `attempt`, `status` and `errorCode`.

`show-report` says for such an investigation: `The investigation is waiting to start again.`, followed by the sentence for its last failure.

- [ ] **Step 1: Write the failing tests.**
  - a model that fails once: the investigation completes with `attempts = 2`, one report, one audit entry and no `error_code`
  - each of `llm_unavailable`, `llm_error`, `invalid_model_output` and `internal_error` three times: `failed` with that code and `attempts = 3`. `llm_model_missing` and `timeout`: `failed` with `attempts = 1`
  - between two attempts: `queued` with the code, not claimable before `run_after`, and another organization's job is done in the meantime
  - the database connection is cut during the model call: the investigation still completes (Review Focus 4)
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the AI engine's tests and `pnpm --filter @opspilot/api exec vitest run test/incidents test/operator`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: try an investigation again after a short failure`.

---

### Task 3: Stopping, and connections that go silent

**Files:** modify `app/job.py`, `app/worker.py`, `app/main.py`, `tests/test_worker.py`

**Interfaces:**
- `async def give_back(connection, job: Job) -> None` sets job and investigation back to `queued`, to run at once, and takes one off `attempts`.
- `Worker.abandon()` ends the current work and gives the job back. `main.py` waits 6 seconds for the job to finish, then abandons it and waits 2 more. Docker kills after 10.

**Silent connections.** All of the worker's connections get TCP keepalive (idle 10 seconds, 3 probes 5 seconds apart) and `idle_in_transaction_session_timeout=30000`, so that the server frees the locks of a worker that is gone.

- [ ] **Step 1: Write the failing tests.**
  - stopping during a long model call: the job is `queued` within the time limit with `attempts = 0`, and a new worker completes it at once
  - the job cannot be given back, because the database is away: the program still ends in time, and the lease makes the job claimable later
  - a transaction that is left open is ended by the server after the limit (with a limit of 1 second in the test)
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the AI engine's tests. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(ai-engine): give an unfinished investigation back when stopping`.

---

### Task 4: Cancel an investigation

**Files:** modify `0020_job_leases.sql` (not applied outside the test databases yet), `investigations.controller.ts`, `investigations.service.ts`, `src/audit/audit.ts`, `test/auth/routes.ts`, `test/audit/audit.test.ts`, `test/incidents/investigation-routes.test.ts`, `apps/ai-engine/tests/test_worker.py`

**Interfaces:**
- `app.cancel_investigation(id uuid) returns text`, for the API's role. It works only in the organization of the transaction. It locks the investigation, and if that is `queued` or `running`, ends it and its job as `cancelled`. It returns the status from before, or null if there is no such investigation.
- `POST /v1/investigations/:id/cancel` with `{}`, for engineers and admins. It answers `200` with the investigation. Cancelling a cancelled one again also gives `200` and changes nothing. One that has ended otherwise gives `409 investigation_finished`. Another organization's gives `404`.
- Audit action `investigation.cancelled`, in the same transaction. The timeline shows it. The worker adds no `investigation.finished`.

The incident's status stays as it is.

- [ ] **Step 1: Write the failing tests.**
  - API: each role; a queued and a running one; twice; a finished one; another organization; a body with a field; the audit entry and the timeline; a new investigation can be started afterwards
  - API: cancelling while another transaction saves the result waits for it, then gives `409`; the other way round, the worker's save fails (Review Focus 2)
  - the API's role cannot update `investigations` or `jobs` itself
  - worker: a queued one that was cancelled is never claimed; cancelling during a model call ends the call within the renewal time, saves nothing, and the next job is done
- [ ] **Step 2: Run them.** Expected: FAIL with `404`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm db:test`, the AI engine's tests, and `pnpm --filter @opspilot/api exec vitest run test/incidents test/auth test/audit test/isolation test/database`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: cancel an investigation`.

---

### Task 5: Prove it, document it, review it

**Files:** `scripts/smoke-jobs.mjs`, `package.json`, `README.md`, the design doc, `docs/TRACKER.md`

- [ ] **Step 1: Write `pnpm smoke:jobs`.** With INC-001 from the simulator, in a new organization:
  - **Killed:** start an investigation, hold it at its first step with a row lock, kill the `ai-engine` container, release the lock and start the container. The investigation completes on its second attempt, with one report and one audit entry. This takes up to 90 seconds because of the lease.
  - **Stopped:** the same with a normal stop. It completes without losing an attempt and without waiting for the lease.
  - **Cancelled:** cancel one that is held at its first step. It is `cancelled` at once, and later still has no report.
  - **Twice:** two starts with one key give one investigation.
  - It works with the real and the fake model, always starts the container again, also after a failure or Ctrl+C, and removes what it stored.

  It stops the AI engine for a moment, and the README says so. Investigations of other organizations that run at that time are not lost: they go on by the same means.
- [ ] **Step 2: Document it.** README: the route for cancelling, what the attempts and `errorCode` mean while an investigation is `queued`, what happens when the AI engine stops, and the sentence about Phase 9 goes away. Design: section 8 follows decisions 1 to 4.
- [ ] **Step 3: Note the row counts of the development database** and back it up, then run `pnpm stack:up`. Expected: `0020` applied, same rows. If an investigation there is `running` or `queued`, stop and ask first, because of decision 6.
- [ ] **Step 4: Run the whole `pnpm check` on its own.** Expected: exit 0. Then all smoke tests and the demo, `smoke:jobs` on its own. Expected: only `PASS` lines and no rows left behind. Stop Ollama's access with a wrong `OLLAMA_BASE_URL` for one demo run: it still ends with the sentence that the model could not be reached, within its minute. Then restore the setting.
- [ ] **Step 5: Break one thing at a time on a copy** with its own `pnpm install`: a claim that ignores expired leases, a save without the token, no limit for each organization, and a cancellation that only changes the job. Expected: a test fails each time.
- [ ] **Step 6: Commit** as `feat: prove reliable jobs on the running stack`.
- [ ] **Step 7: One independent review** of the whole branch, with the Review Focus above. Fix its critical and important findings, each with a test that failed first, and run `pnpm check` again.
- [ ] **Step 8: Set Phase 9 to 🟢** in the tracker with its proof, remove the Phase 4 leftover that is done, and add new ones. Commit, then ask about merging.

## Left for later phases

- **Phase 10:** checkpoints, so that a retry goes on where the last attempt stopped. Until then it starts from the beginning, which takes seconds. Also the budgets, and a check for cancellation before each tool.
- **Phase 13:** showing attempts and a cancel button.
- **Phase 15:** counters for waiting and failed jobs.
- **Not planned:** a fair order between organizations that queue many investigations. With one engine, they are done in the order they were started.
