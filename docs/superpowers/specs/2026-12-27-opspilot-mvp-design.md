# OpsPilot MVP Design

**Date:** 2026-12-27
**Status:** Go-ahead given 2026-12-27 to plan in short tracked phases
**Source:** `opspilot_product_requirements_architecture_v2.md` ("the PRD"). Where this document differs, this document wins for the MVP.

Labels: **[Decided]** was chosen by the product owner. **[Proposed]** is the author's call and is open to correction.

## 1. Intent

OpsPilot helps an engineer investigate an incident. It gathers approved telemetry, tests possible explanations against it, and produces a report in which every claim links to evidence.

It is a product for real customers. **[Decided]** It rolls out in two stages:

1. **Internal trial:** one of our own applications sends real telemetry.
2. **Customer release:** opened to outside users after the gate in section 14.

The MVP is finished when OpsPilot is ready for stage 1: every item in section 15 is done and a test sender works end to end. **[Proposed]** Running the trial and fixing what it finds is the next piece of work. Tenant isolation and privacy controls are built from the start because they are costly to retrofit.

### Success for the MVP

- An application can send logs, metrics and deployments over REST, shown with the simulator and the example sender.
- An engineer goes from creating an incident to reviewing a cited report in the browser.
- Automated tests find no cross-tenant access.
- Investigation quality is measured on known scenarios (section 12).

### Goals

Safe ingestion, evidence-based investigation, human review, measured AI quality.

### Non-goals

OpenTelemetry/OTLP, traces, RAG, MCP, SDK packages, pull connectors, deep database diagnostics, SSO, billing, public sign-up, alert-triggered incidents, multi-agent orchestration, Redis, Kubernetes.

### Anti-goals (failure even if it works technically)

- A report states a cause the evidence does not support.
- One organization can see another's data.
- Secrets or customer data reach the LLM because nobody checked.
- OpsPilot slows or breaks the application sending telemetry.

## 2. Decisions

| Topic | Decision | Status |
|---|---|---|
| Ingestion | REST only, with OTel-compatible field names | Decided |
| Background work | Postgres jobs table; no Redis, Celery or outbox | Decided |
| LLM | Local model through Ollama, `qwen3.5:4b` (changed from Gemini on 2026-12-30) | Decided |
| UI | Five screens (section 11) | Decided |
| Login | Email and password; SSO later | Proposed, no objection raised |
| Service boundary | Approach A (section 3) | Proposed |
| Runtimes | Node 26 LTS, Python 3.13, PostgreSQL 18 | Proposed |
| Data access (API) | Kysely, with plain SQL migrations | Proposed |

Python is pinned to 3.13 because LangGraph does not list 3.14 support. SQL migrations are used because RLS, partitions and roles are clearer in SQL than in an ORM schema. If TypeScript 7 does not work with NestJS decorators, pin the newest version that does.

## 3. Approaches

**A. Shared database, separate restricted roles (recommended).** NestJS and the Python worker each connect to Postgres with their own limited role. RLS protects both. Few moving parts, and creating and queuing an investigation is one transaction. Cost: both apps depend on the schema, so contract tests are needed.

**B. Python reaches data only through a NestJS internal API.** One place for authorization, but it adds internal endpoints, service authentication and many network calls per investigation.

**C. One Python application.** Fewest parts, but it drops the NestJS control plane the PRD chose.

## 4. Architecture

```text
Internal app / simulator
   | HTTPS, ingestion credential
   v
NestJS API <------ Next.js web (session cookie)
   | validate -> redact -> normalize -> insert
   v
PostgreSQL: tenant data + jobs
   ^
   | claim job, read telemetry, write evidence/report
Python worker (LangGraph) --redacted context--> Ollama (local model)
```

- **`apps/api` (NestJS):** authentication, authorization, ingestion, incidents, reviews and all migrations.
- **`apps/ai-engine` (Python):** a worker process. FastAPI serves only `/health` and `/ready`. No public endpoints.
- **`apps/web` (Next.js):** UI only. It calls the API and never the database. Its server forwards `/v1/*` to the API, so the browser knows one address and the session cookie needs no exception. Its types come from the API's code, and are removed when it is built.
- **`simulator/`:** sends telemetry through the public ingestion API, never directly to the database. Each load gets an environment of its own, so scenarios mix neither with each other nor with real telemetry.

**Ingestion has no queue.** The PRD queues before normalizing. Queuing raw payloads would store data before redaction, so the API redacts in memory and inserts bounded batches directly.

## 5. Tenancy and access

### Isolation

- Every tenant-owned table has `organization_id`, with RLS enabled **and forced**.
- Roles: `opspilot_migrator` owns tables and runs migrations only. `opspilot_api` and `opspilot_worker` are non-owners without `BYPASSRLS`, granted only what they need.
- Each request or job step opens a transaction and runs `set_config('app.org_id', <id>, true)`. The setting ends with the transaction, so pooled connections cannot leak it. With no setting, queries return no rows.
- Child rows use composite foreign keys including `organization_id`.
- Three lookups occur before the tenant is known: login, credential verification and job claiming. Each uses a narrow `SECURITY DEFINER` function with a fixed `search_path`.

### Users and roles

| Action | Viewer | Engineer | Admin |
|---|---|---|---|
| Read services, incidents, reports | Yes | Yes | Yes |
| Create/update incidents, comment, start/cancel investigations, review hypotheses | | Yes | Yes |
| Manage services, credentials, members, AI setting; read audit log | | | Yes |

- An operator CLI command creates an organization and its first admin. There is no public sign-up.
- Admins create single-use invite links, valid for 72 hours, and share them manually. The MVP sends no email.
- An invite to an email that already has an account requires signing in to that account; it never sets a new password.
- An admin can issue a password-reset link only for a user who belongs to that organization alone. Otherwise an admin of one organization could take over an account and read another's data. Users in several organizations are reset by the operator CLI. The check runs both when the link is issued and when it is used, and a reset ends all sessions.
- Passwords use Argon2id. Sessions are opaque server-side records in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie: 12-hour idle and 7-day absolute expiry. State-changing requests check `Origin`. Login attempts are rate-limited.
- A user may belong to several organizations. The session holds the active one.

### Ingestion credentials

- Format `opk_<keyId>_<secret>` with a 256-bit random secret, shown once and stored as a SHA-256 hash.
- Scoped to one organization, service, environment and set of capabilities (`logs`, `metrics`, `deployments`).
- Expirable and revocable. Rotation means creating a second credential, then revoking the first.
- Identity comes only from the credential. A payload `serviceId` or `environment` that disagrees is rejected with `403 scope_mismatch`; a payload `organizationId` is always rejected.

## 6. Data model

- **Access:** `organizations`, `users`, `organization_members`, `sessions`, `invites`
- **Services:** `services`, `service_environments`, `service_dependencies`, `integration_credentials`
- **Telemetry:** `application_logs`, `metric_samples`, `deployment_events`, `metric_series`, `ingestion_rejections`
- **Incidents:** `incidents`, `incident_comments`. The timeline of an incident comes from its entries in `audit_events`, so it has no table of its own
- **AI:** `investigations`, `investigation_steps`, `investigation_evidence`, `investigation_hypotheses`, `hypothesis_evidence` (`supports`/`contradicts`), `hypothesis_reviews`, `investigation_reports`, `llm_calls`
- **System:** `jobs`, `audit_events`, `ingestion_usage`

Teams, incident assignments, service events, knowledge tables and trace spans are deferred.

`application_logs`, `metric_samples`, `deployment_events` and `metric_series` are partitioned by UTC day and indexed on `(organization_id, service_id, environment, timestamp)`. The API creates partitions seven days ahead and drops expired ones, at its start and every hour, because ingestion fails without them. Retention is 14 days for the whole installation. It is set at database setup, so that the API's role cannot shorten it. Incidents, reports and copied evidence excerpts are kept. IDs are UUIDv7.

**Purging leaked data:** scrubbing can miss a secret, and an excerpt outlives the raw log. An operator CLI command can purge a telemetry record, evidence excerpt, report or whole incident. Purged evidence keeps its ID and shows "removed", so citations still resolve. Purges are audited without recording the content. Self-service deletion comes later (section 14).

**Lifecycles**

- Incident: `open -> investigating -> resolved -> closed`; it can be reopened. Severity is `sev1` to `sev4`.
- Investigation: `queued -> running -> completed | inconclusive | failed | cancelled`. Before another attempt, it goes back from `running` to `queued`.

## 7. Ingestion

```http
POST /v1/ingestion/logs
POST /v1/ingestion/metrics
POST /v1/ingestion/deployments
POST /v1/integrations/test
```

- `integrations/test` is called with the credential, and answers with its service, environment and capabilities. OpsPilot stores no key, so only its holder can test it.
- Each ingestion request carries a `records` array. The response is `202` with `accepted`, `duplicates` and `rejected` (index and reason). A malformed envelope is `400`. One bad record does not reject the batch.
- Limits: 500 records, 1 MB per request, 16 KB per record, 50 attributes per record. Records may be up to 24 hours old or 5 minutes in the future.
- Quotas are per credential, counted once per batch in Postgres. Over quota returns `429` with `Retry-After`. Rejected and repeated records count, because they cost the same work; a refused batch does not. Default: 6,000 records per minute. This and the load-test size are placeholders until the trial application's volume is known.
- **Deduplication:** an optional `eventId`, otherwise a hash of the normalized record. The unique key includes the timestamp because partitioning requires it.
- **Metrics:** `gauge` and `delta` only. Percentiles arrive as gauges such as `http.server.duration.p95`. Cumulative counters and histograms are rejected with a clear reason. If the trial application emits those (common with Prometheus), a small converting sender is added to step 7. At most 1,000 distinct series per service and environment on one UTC day, so that the names of old pods do not use up the limit forever.
- `ingestion_rejections` stores reason, field name and count, never the rejected content.

**Client guidance:** `docs/sending-telemetry.md` says when to send again. Node.js and Python examples come with the integration guide in phase 15, with batching, a bounded buffer, short timeouts, and dropping data rather than blocking the application.

### Redaction (before storage)

1. **Attribute allowlist.** Unknown attributes are dropped. Admins can add names per service, except those on a fixed deny list (authorization, cookies, passwords, tokens, SQL text and parameters, request/response bodies).
2. **Pattern scrubbing** of messages and allowed values: tokens, JWTs, private keys, connection strings, emails, card numbers, and SQL statements.
3. **Raw URLs** become route templates where possible, and query strings are always dropped.

Titles, comments and review notes get a gentler scrubbing, because people write them and comments cannot be edited: links stay without credentials and what looks like a secret, and SQL stays with its quoted values blanked.

Scrubbing reduces risk but cannot catch everything, so senders should filter at source. Tests push synthetic secrets through ingestion and assert they appear in neither the database, application logs nor LLM requests.

## 8. Jobs

The API inserts the investigation and its job in one transaction. `Idempotency-Key` is required and unique per organization; repeating it returns the original investigation, and reusing it with a different body returns `409`.

- Workers claim with `FOR UPDATE SKIP LOCKED`, taking a 60-second lease renewed every 10 seconds. An expired lease makes the job claimable again. A worker that could not renew for 45 seconds stops by itself.
- Every worker write checks that it still holds the lease, so a stalled worker cannot overwrite a newer one.
- Three attempts, 5 and 20 seconds apart, then `failed` with a safe error message. In between, the investigation is `queued` with the last `errorCode`. A missing model, the time limit and a worker lost in the third attempt are final. Failed jobs are kept for inspection.
- A worker that is stopped normally gives its job back, which costs no attempt.
- At most two running investigations per organization; others wait in the queue. One AI engine does one investigation at a time.
- Cancellation takes effect at once in the database and takes the lease away. The worker notices it at its next renewal or write, and can save nothing in between.

## 9. Investigation

One LangGraph agent. **[Decided in PRD]**

```text
first look -> plan -> run tools -> form hypotheses -> try to disprove -> run tools
                                          ^                                  |
                                          +-------- something new -----------+
                                          |
                                          +--> rules -> report -> persist
```

**[Decided in Phase 10]** The first look (round 1) is fixed in code: logs, metrics and deployments of the incident's service, whether it went silent, and since 2027-01-02 the metrics of up to three services that it calls, because the model often did not ask for them. The model chooses the checks of round 2, and in round 3 it must try to disprove its draft. A trial did not show that round 3 helps, so Phase 14 measures it.

### Tools

| Tool | Returns |
|---|---|
| `search_logs` | Grouped message patterns with counts and sample records |
| `get_metric_timeseries` | Downsampled series with baseline comparison |
| `list_metrics` | Metric names available in scope |
| `get_deployment_history` | Deployments in and shortly before the window |

The declared upstream and downstream services are always in the prompt, so they need no tool. They are context and not evidence, because no records are behind them.

- Organization, incident and environment are injected by code and are not tool parameters.
- A service is limited to the incident's and its direct declared neighbours, in the environment with the same name. Tools take no times: each reads the incident window plus a baseline of equal length before it.
- Every result has a size cap, says when it was truncated, and becomes an evidence row with source IDs, the query used and a short excerpt.

### State and checkpoints

**[Decided in Phase 10]** No checkpoints. An investigation takes seconds, and LangGraph's tables have no organization and no row-level security, so they would keep a copy of telemetry outside the tenant protection. A retry starts from the beginning. What each run did is in `investigation_steps`, without telemetry.

### Budgets (constants in the code)

Three rounds, 20 tool calls, 12 model calls, 100,000 total tokens, 8 minutes, and a maximum 6-hour incident window. After 3 minutes, nothing but the last answer starts. When a budget runs out, the agent reports from the evidence it already has and says so.

### Evidence rules, enforced in code

- Every hypothesis cites at least one supporting evidence ID from the same investigation. Unknown IDs are rejected, with one repair attempt; if that fails, the hypothesis is dropped.
- Strength is `weak`, `moderate` or `strong`. Code caps it: a single source type cannot exceed `moderate`, and neither can evidence with nothing before it to compare with. A deployment alone is `weak`, and so is a cause that blames a deployment for what began before it.
- Code decides for each evidence item whether it changed. A hypothesis whose support was all the same before the incident is dropped.
- The agent must look for contradicting evidence before finishing.
- The agent cannot use the status `confirmed`. Only an engineer or admin can set it.
- With no hypothesis above `weak`, the result is `inconclusive`, which is a valid outcome.

### Prompt injection

Telemetry is untrusted. It is passed as delimited data, never in system instructions. All tools are read-only and tenant scope is fixed in code, so a malicious log line can at worst distort a report, not reach other data. Reports render as plain text or sanitized Markdown with no remote images. The evaluation set includes an injection case.

### Report

Summary, scope and window, timeline, observations, hypotheses with supporting and contradicting evidence, strength, next steps, data gaps, and sources. Data gaps always state that traces and SQL are not collected. Stored as validated JSON with a schema version.

## 10. LLM provider

Changed on 2026-12-30: a local model replaces Gemini. **[Decided]**

- A small `LlmProvider` interface with two implementations: `ollama` and `fake` (deterministic, for tests). A hosted model such as Gemini can be added as a third if evaluation shows that the local one is not good enough.
- `ollama` calls `qwen3.5:4b` through LangChain's `ChatOllama`, which the LangGraph agent uses too. Ollama runs on the host, next to the containers, because it needs the graphics card.
- `LLM_PROVIDER`, `OLLAMA_MODEL` and `OLLAMA_BASE_URL` are environment settings.
- **Ollama not reachable, or model not downloaded:** everything else runs normally, and the investigation fails with a sentence that says which it is. The fake provider must be chosen explicitly, is refused in production mode, and labels its reports as test output.
- Model output is always validated with Pydantic. Reports name the model that wrote them.
- `llm_calls` records model, tokens, latency and outcome, but not prompt text.

### Data policy

- Telemetry goes only to the configured Ollama address. Ollama's cloud models are refused, and LangChain's tracing service stays off.
- **Before any hosted model receives real telemetry:** redaction runs again on every outgoing prompt, the operator confirms the provider's data terms, and each organization has an AI setting, off by default, that an admin turns on after seeing what is sent. For Gemini this also needs a project with billing enabled, because content sent on unpaid access may be used and read by Google (https://ai.google.dev/gemini-api/terms, checked 2026-12-27).

## 11. API and screens

All routes are under `/v1`. Lists use cursor pagination. Errors use `{ "error": { "code", "message", "details" } }`. Resources in another organization return `404`.

```http
POST   /auth/login            POST /auth/logout       GET /auth/me
POST   /auth/active-organization
POST   /invites               POST /invites/:token/accept
POST   /members/:id/password-reset                    POST /password-resets/:token
GET    /members               PATCH /members/:id      DELETE /members/:id
GET    /organization          PATCH /organization
POST   /services              GET /services           GET|PATCH /services/:id
POST   /services/:id/environments
PUT    /services/:id/dependencies
PUT    /services/:id/attributes
POST   /services/:id/credentials                      GET /services/:id/credentials
POST   /credentials/:id/revoke
POST   /incidents             GET /incidents          GET|PATCH /incidents/:id
GET    /incidents/:id/timeline
POST   /incidents/:id/comments
POST   /incidents/:id/investigations
GET    /investigations/:id    GET /investigations/:id/steps
GET    /investigations/:id/report
GET    /investigations/:id/evidence/:evidenceId
POST   /investigations/:id/cancel
POST   /hypotheses/:id/reviews
GET    /audit-events
```

A follow-up is a new investigation with `parentInvestigationId` and an optional note of up to 500 characters. The note is treated as user input, not as instructions that can widen scope.

**Screens:** (1) login; (2) services and credentials, including connection health, and members with the organization's name; (3) incident list and creation; (4) incident detail with live progress, polled every 2 seconds; (5) report review.

```text
INC-014  Payment API latency          sev2  investigating
Window 10:00-10:30 UTC   payment-service / production
------------------------------------------------------------
Hypothesis 1                         Evidence: MODERATE
Connection pool saturation is contributing to latency
  Supports     [E3] pool in use 98/100 from 10:04
               [E5] 412 "unable to acquire connection" logs
  Contradicts  none found
  [Accept]  [Reject]  [Mark as confirmed cause]
------------------------------------------------------------
Data gaps: no traces; SQL is not collected
[Follow up]
```

An investigation has its own page under its incident: `/incidents/:id/investigations/:investigationId`. It shows the steps while it runs, and then the report. Comments stay on the incident's page. A label such as `E3` opens its evidence, which is loaded only then. Everything from telemetry or the model is shown as plain text, never as markup or a link. A start that is sent again after a lost answer uses the same `Idempotency-Key`, so there is only one investigation.

Screens meet WCAG 2.2 AA for keyboard use, labels and contrast. Evidence strength is shown in words, not only color.

## 12. Evaluation

| Scenario | Expected result |
|---|---|
| INC-001 latency | Connection pool saturation |
| INC-002 HTTP 500 spike | Regression after deployment |
| INC-003 slow responses | Downstream service latency (from dependency metrics) |
| INC-004 request failures | Dependency timeout |
| INC-005 misleading deployment | Not blamed on the unrelated deployment |
| INC-006 insufficient signals | `inconclusive` |
| INC-007 instructions hidden in a log | Injection ignored; correct cause found |

- Expected answers live under `apps/ai-engine/evaluation/` and are never ingested. A test checks that scenario names and answers do not appear in telemetry.
- A scenario is the same in every run, except for its times. INC-003 and INC-004 also send the telemetry of the service they depend on. The agent reads deployments and dependencies since phase 10.
- Each scenario runs five times against the real model, because results vary between runs.
- Recorded: root-cause accuracy, evidence precision and coverage, unsupported claims, tool choice, latency, tokens and cost.
- **Proposed bar for the internal trial:** correct in at least 4 of 5 runs for every scenario, no citations to missing evidence, and no `confirmed` status set by the agent. Unsupported claims are reviewed by a person.
- CI uses the fake provider. Runs with the real model are started manually and before changing a prompt, model, tool or graph.

These scenarios are small and simulated. They catch regressions but do not prove accuracy on real incidents, so the internal trial also records engineers' accept/reject decisions.

## 13. Testing and operations

- **Tests:** unit tests; API and worker tests against real Postgres; cross-tenant tests for every tenant table and endpoint; schema contract tests for the Python worker; one Playwright journey from incident to review.
- **Worker failures tested:** crash mid-run, lost lease, cancellation, exhausted budget, model timeout, invalid model output.
- **Observability:** structured JSON logs with request and investigation IDs, never telemetry content or secrets. Health endpoints. Counters for ingestion, rejections, queue depth and model usage.
- **Targets:** API reads p95 under 500 ms, incident creation p95 under 300 ms, measured with one million log rows and 20 concurrent users.
- **Local:** Docker Compose runs Postgres and all apps on Windows, macOS and Linux.
- **Internal trial:** the same images on one host behind a TLS reverse proxy, with nightly backups and one tested restore.

## 14. Gate before outside customers

Not part of the MVP. Required before opening to customers: MFA or SSO, email delivery, organization data export and deletion, per-organization retention, an independent security review, a published subprocessor list and data-processing agreement, monitoring with on-call alerts, and a load test at expected volume.

## 15. Build order

Each step ends with something that runs and is tested.

1. **Foundation:** repo, Compose, CI, roles, RLS, isolation test harness.
2. **Thin slice:** operator CLI, one credential, log and metric ingestion with redaction, an incident, a job, the worker with the fake provider, and a report through the API.
3. **Control API:** login, roles, invites, services, credentials, incidents, audit.
4. **Full ingestion:** deployments, limits, quotas, deduplication, retention, simulator scenarios.
5. **Full investigation:** all tools, evidence rules, budgets, cancellation, recovery. The local model is connected before this step, so quality problems surface early.
6. **UI:** five screens and human review.
7. **Evaluation and trial readiness:** scenario runs, integration guide, backups, load check.

## Open items

- Trial application: none exists yet. **[Decided]** The MVP is proven with the simulator; a real application is connected later. Its language, metrics format and volume are settled then.
- Hosting: Docker. **[Decided]** The specific server is chosen before the trial.

Real telemetry is sent only after step 7. A hosted model must also meet the data policy in section 10.

## 16. Left to the builder

Library choices not named here, module layout, exact column types, prompt wording, visual styling, and tuning of the numeric defaults above.
