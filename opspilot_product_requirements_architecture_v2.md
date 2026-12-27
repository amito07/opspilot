# OpsPilot --- Product Requirements, Architecture & Technical Specification

**Version:** 2.0\
**Updated:** 2026-12-27\
**Product:** Enterprise SaaS\
**Initial data source:** Simulated\
**AI implementation:** Python

## 1. Executive summary

OpsPilot is an AI-powered incident investigation platform for enterprise
engineering, SRE, and DevOps teams. It correlates approved application
logs, metrics, distributed traces, deployment events, service metadata,
and optional runbooks to produce traceable, evidence-backed
investigations.

Its differentiator is controlled operational data access, stateful
investigation orchestration, evidence correlation, uncertainty-aware
reporting, and measurable AI quality---not simply an LLM that calls
tools.

### Guiding principles

-   Evidence before conclusions; correlation is not proof of causation.
-   Deterministic tools handle retrieval, aggregation, validation, and
    authorization.
-   The LLM receives bounded context and tools, never unrestricted
    infrastructure access.
-   Human review remains part of incident resolution.
-   Strict tenant isolation applies to ingestion, storage, retrieval, AI
    execution, caching, and reporting.
-   Customer data collection is configurable and minimized.
-   Reports distinguish observed facts, correlations, hypotheses, and
    confirmed causes.

## 2. Target users and use cases

**Users:** SRE/DevOps engineers, backend and platform engineers,
incident commanders, engineering managers, enterprise operations teams.

**Use cases:** 1. Performance degradation investigation. 2. Application
error spike investigation. 3. Deployment-related incident investigation.
4. Dependency and downstream-service latency investigation. 5.
Runbook-assisted investigation. 6. Evidence-backed incident reporting.

**Workflow:** Engineer creates/selects incident → selects service,
environment, and time window → starts investigation → OpsPilot creates
async session → AI retrieves approved signals → correlates evidence →
forms hypotheses → performs bounded additional checks → persists
structured report → engineer reviews, comments, accepts/rejects
hypotheses, requests follow-up, and closes incident.

## 3. Scope and roadmap

### MVP P0

-   Organization/user management, authentication, RBAC.
-   Service registry and environment metadata.
-   Incident CRUD and incident timeline.
-   Simulated logs, metrics, deployment ingestion.
-   Integration credentials and service registration.
-   REST ingestion API and normalization pipeline.
-   Async AI investigation, evidence/hypothesis persistence, structured
    reports.
-   Basic audit events and tenant isolation tests.

### P1

-   OpenTelemetry ingestion and Collector support.
-   Distributed traces.
-   Knowledge base and RAG.
-   Customer-side/private collector.
-   Agent execution traces, token/latency/cost tracking.
-   Evaluation datasets and regression tests.
-   Retention and ingestion controls.

### P2

-   Prometheus/Grafana and cloud monitoring connectors.
-   CI/CD and source-control integrations.
-   Optional customer-authorized deep diagnostics.
-   Private/self-hosted deployment options.

Avoid Kafka, Kubernetes, multiple specialized databases, multi-agent
orchestration, and broad integrations in the first milestone unless a
measured requirement justifies them.

## 4. System architecture

### 4.1 Logical planes

1.  **Presentation:** Next.js + TypeScript.
2.  **Control plane:** NestJS SaaS API, identity, tenancy, service
    registry, incidents, integrations, authorization.
3.  **Integration/ingestion plane:** credential validation, protocol
    receivers, normalization, filtering, queueing, ingestion workers.
4.  **AI plane:** Python + FastAPI + LangGraph.
5.  **Data plane:** PostgreSQL, pgvector, Redis, initially simulated
    operational data.

These are logical boundaries, not a mandate for many microservices.
Start with a small number of independently running applications and
modular internals.

### 4.2 Technology choices

  Area                    Initial choice
  ----------------------- --------------------------------------
  Frontend                Next.js + TypeScript
  Control API             NestJS
  AI service              Python + FastAPI
  Agent orchestration     LangGraph
  LLM                     OpenAI API or provider abstraction
  Primary DB              PostgreSQL
  Vector search           pgvector
  Queue/cache             Redis
  Background processing   Python worker / Celery or equivalent
  Telemetry standard      OpenTelemetry
  Deployment              Docker
  Cloud                   AWS

### 4.3 High-level architecture

``` text
Customer applications and infrastructure
  ├─ OpenTelemetry SDKs / Collector
  ├─ OpsPilot SDKs (optional)
  ├─ REST ingestion API
  ├─ Deployment/event webhooks
  └─ Pull connectors (later)
          |
          v
OpsPilot Integration Gateway
  ├─ Authenticate credential
  ├─ Resolve organization/service/environment
  ├─ Authorize ingestion capability
  ├─ Validate payload and quotas
  └─ Filter/redact configured attributes
          |
          v
Ingestion queue -> Normalize/enrich workers
          |
          v
Logs / Metrics / Traces / Deployment events
          |
          v
Incident API -> LangGraph investigation
          |
          v
Evidence -> Hypotheses -> Structured report -> Human review
```

## 5. External application integration

OpsPilot must not force every customer application to use one
proprietary data format. Accept multiple integration methods and
normalize them into a common internal model.

### 5.1 OpenTelemetry --- preferred standard

OpenTelemetry is the primary vendor-neutral standard for logs, metrics,
and distributed traces.

``` text
Customer application
  -> OpenTelemetry SDK/instrumentation
  -> Customer-managed OpenTelemetry Collector
  -> OpsPilot OTLP endpoint
  -> validation / filtering / normalization / queue
  -> OpsPilot storage
```

The Collector can batch, filter, transform, and export telemetry.
Customers can control what leaves their environment.

Illustrative configuration:

``` yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch:
    timeout: 5s

exporters:
  otlphttp/opspilot:
    endpoint: https://ingest.opspilot.example
    headers:
      Authorization: "Bearer ${OPSPILOT_TOKEN}"

service:
  pipelines:
    logs:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/opspilot]
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/opspilot]
```

This is illustrative; production configuration depends on the supported
exporter/protocol, TLS, authentication, and Collector version.

**Important:** OpenTelemetry instrumentation can capture sensitive
attributes depending on configuration. OpenTelemetry adoption alone does
not guarantee safe export. Configure attribute allowlists, disable
request/response body and SQL parameter capture, redact secrets, and
test actual exported payloads.

### 5.2 SDK integration

Provide convenience SDKs without recreating all OpenTelemetry
instrumentation. Initial priorities: Node.js and Python; Go later.

``` typescript
import { OpsPilot } from "@opspilot/node-sdk";

const opspilot = new OpsPilot({
  apiKey: process.env.OPSPILOT_API_KEY,
  serviceId: "payment-service",
  environment: "production",
});

opspilot.captureEvent({
  type: "payment.processing.failed",
  attributes: {
    requestId: "req-123",
    failureCategory: "dependency_timeout"
  }
});
```

SDKs need batching, bounded buffering, retry/backoff, flush on graceful
shutdown, timeouts, and safe failure behavior. Telemetry delivery must
not block or destabilize customer requests.

### 5.3 REST API and webhooks

``` http
POST /v1/ingestion/logs
POST /v1/ingestion/metrics
POST /v1/ingestion/events
POST /v1/ingestion/deployments
POST /v1/integrations/test
```

Deployment example:

``` json
{
  "eventType": "deployment.completed",
  "serviceId": "payment-service",
  "environment": "production",
  "version": "v2.4.1",
  "previousVersion": "v2.4.0",
  "deployedAt": "2026-12-27T15:30:00Z",
  "status": "success"
}
```

Webhooks must be authenticated, timestamped, replay-resistant, and
idempotent. Validate signatures where supported.

### 5.4 Pull connectors

Some systems expose monitoring APIs that OpsPilot can query on a
schedule. Add pull connectors later with explicit customer
authorization, scoped credentials, rate limits, and clear retention
rules. Push is the primary MVP model; pull is optional.

### 5.5 Integration onboarding

1.  Organization admin registers service and environment.
2.  OpsPilot creates a service-scoped ingestion credential.
3.  User chooses OpenTelemetry, SDK, or REST/webhook.
4.  User configures endpoint and secret in their environment.
5.  Test event is sent and verified.
6.  Dashboard shows connection health and ingestion status.

Credentials must be scoped to organization, service, environment, and
capabilities; hashed at rest where practical; rotatable, revocable,
expirable, rate-limited, and audited. Never trust payload
`organizationId` to establish tenant identity. Resolve tenant and
service from the authenticated credential.

## 6. Canonical telemetry model

Different source formats (Winston, Pino, Python logging, Go logging,
OpenTelemetry) should normalize to a common schema.

Example:

``` json
{
  "id": "log_123",
  "organizationId": "org_123",
  "serviceId": "service_123",
  "environment": "production",
  "timestamp": "2026-12-27T15:30:00Z",
  "severity": "ERROR",
  "message": "Unable to acquire database connection",
  "traceId": "trace_123",
  "spanId": "span_456",
  "attributes": {
    "requestId": "req_123",
    "http.route": "/payments",
    "http.request.method": "POST"
  },
  "source": {
    "type": "opentelemetry",
    "originalSeverity": "ERROR"
  }
}
```

  -----------------------------------------------------------------------
  Data type                           Important fields
  ----------------------------------- -----------------------------------
  Logs                                Timestamp, severity, message,
                                      trace/span IDs, attributes

  Metrics                             Timestamp, name, value, unit,
                                      labels, aggregation

  Traces                              Trace/span/parent IDs, service,
                                      operation, duration, status

  Deployments                         Service, version, environment,
                                      status, time, actor/source

  Events                              Event type, timestamp, service,
                                      attributes

  Service metadata                    Name, environment, dependencies,
                                      ownership
  -----------------------------------------------------------------------

Normalization requirements: schema validation; severity/time
normalization; trusted tenant/service attachment; provenance
preservation; deduplication; malformed-event quarantine;
late/out-of-order handling; payload, batch, attribute, and cardinality
limits; redaction before storage; treat telemetry as untrusted input.

## 7. Enterprise privacy and database-access boundary

### 7.1 Core principle

**OpsPilot does not need direct access to customer business databases or
raw SQL queries to perform useful incident investigations.**

The default model is observability-based. OpsPilot analyzes signals
customers explicitly choose to export: - Filtered application logs. -
Metrics and aggregated measurements. - Distributed traces with
configured attributes. - Deployment and infrastructure events. - Service
metadata and dependency relationships. - Approved runbooks and
operational documentation.

OpsPilot should not sit in the customer's database request path,
intercept application SQL, or require unrestricted database credentials.

### 7.2 Default collection policy

  -----------------------------------------------------------------------
  Data                    Default policy          Purpose
  ----------------------- ----------------------- -----------------------
  Endpoint route template Allowed with controls   Identify affected
  and HTTP method                                 routes without raw URL
                                                  identifiers

  Status code and request Allowed                 Detect errors and
  duration                                        latency

  Sanitized error         Allowed after redaction Identify failure
  category/message                                patterns

  DB connection pool      Allowed                 Detect resource
  utilization                                     exhaustion

  Connection acquisition  Allowed                 Identify pool
  wait time                                       contention

  Aggregated              Allowed if configured   Detect database
  query-duration metrics                          performance degradation

  Trace/span duration and Allowed with attribute  Follow dependencies
  status                  filtering               

  Deployment metadata     Allowed                 Correlate releases

  Raw SQL statements      Disabled by default     May expose proprietary
                                                  business logic

  SQL parameters/bind     Prohibited by default   May contain
  values                                          personal/confidential
                                                  data

  Database credentials    Never collect           Secrets stay in
                                                  customer infrastructure

  Full request/response   Disabled by default     May contain sensitive
  bodies                                          customer data
  -----------------------------------------------------------------------

### 7.3 OpenTelemetry safety controls

Instrumentation may attach sensitive attributes. Document and enforce: -
Attribute allowlists. - Drop authorization headers, cookies, tokens,
secrets, and personal data. - Disable request/response body capture by
default. - Disable SQL parameter capture. - Avoid raw SQL text by
default; sanitize/normalize statement attributes locally if enabled. -
Prefer route templates such as `/payments/{id}` over raw URLs containing
identifiers. - Filter in the customer's Collector before export. - Test
exported payloads with synthetic sensitive values.

Redaction should occur as close to the source as practical. A
server-side validation/redaction layer provides additional protection.

### 7.4 How AI can investigate without SQL

Example incident: Payment API latency rises from around 200 ms to 4
seconds.

OpsPilot receives: - API latency increases. - DB connection pool reaches
98/100. - Connection acquisition wait time rises. - Application logs
show connection acquisition timeouts. - No deployment is observed in the
incident window.

The AI can hypothesize that connection pool saturation contributes to
latency, citing metric and log evidence without seeing SQL.

**Limitation:** These signals cannot identify the exact slow query or
prove root cause. The report must disclose the limitation and recommend
further customer-side diagnostics.

### 7.5 Optional customer-controlled deep diagnostics

For incidents requiring deeper database information, use a customer-side
collector/diagnostic agent:

1.  Customer deploys the collector inside its own infrastructure.
2.  Collector uses customer-managed, read-only, least-privilege
    permissions.
3.  It reads approved database monitoring views or platform APIs---not
    application tables by default.
4.  It retrieves or computes approved summaries locally.
5.  Sensitive fields are filtered before transmission.
6.  Only approved diagnostic results are sent to OpsPilot.
7.  Every operation is scoped, logged, and auditable.

Example:

``` json
{
  "database": "postgresql",
  "diagnostics": {
    "active_connections": 98,
    "max_connections": 100,
    "slow_query_count": 12,
    "connection_wait_ms": 2800
  },
  "sql_text_included": false,
  "parameters_included": false
}
```

Optional deeper access requires explicit customer configuration and
authorization. Prefer summaries, normalized query fingerprints, and
aggregated statistics over raw SQL. If a customer elects to share query
text or execution plans, document the risk, scope permission, redact
literals, and provide disable/revoke controls.

### 7.6 Deployment models

  ---------------------------------------------------------------------------
  Model                   Data handling           Suitable for
  ----------------------- ----------------------- ---------------------------
  SaaS ingestion          Approved telemetry sent Standard SaaS
                          to OpsPilot cloud       

  Private/customer-side   Collection/filtering    Security-conscious
  collector               and optional            enterprises
                          diagnostics inside      
                          customer                
                          infrastructure;         
                          approved results        
                          exported                

  Self-hosted/private     Processing and storage  Strict
  OpsPilot                remain                  data-residency/regulatory
                          customer-controlled     needs
  ---------------------------------------------------------------------------

MVP: SaaS ingestion with customer-side OpenTelemetry Collector support.
Keep architecture compatible with private collectors and later
self-hosting.

### 7.7 Security boundaries

-   No direct production DB access by default.
-   No raw SQL or SQL parameters by default.
-   No database credentials sent to OpsPilot.
-   No automatic request/response body collection.
-   Customer-controlled allowlists and redaction.
-   Least-privilege read-only access for optional diagnostics.
-   Explicit approval for sensitive diagnostic capabilities.
-   Tenant isolation across ingestion, storage, retrieval, AI, cache,
    and reports.
-   Audit diagnostic access and integration changes.
-   Configurable retention, deletion, and export policies.

## 8. Database design

Use shared PostgreSQL for MVP, with `organization_id` on tenant-owned
records and PostgreSQL RLS.

**Organization/access:** `organizations`, `users`,
`organization_members`, `teams`, `team_members`.

**Services/integrations:** `services`, `service_environments`,
`service_dependencies`, `integration_credentials`,
`integration_connections`, `ingestion_sources`.

**Incidents:** `incidents`, `incident_events`, `incident_assignments`,
`incident_comments`.

**Operational data:** `application_logs`, `metric_samples`,
`trace_spans` (later), `deployment_events`, `service_events`.

**AI:** `investigation_sessions`, `investigation_steps`,
`investigation_hypotheses`, `investigation_evidence`,
`investigation_reports`.

**Knowledge/evaluation:** `knowledge_documents`, `knowledge_chunks`,
`evaluation_datasets`, `evaluation_cases`.

Security: tenant identity comes from authenticated membership or
validated integration credentials; never from LLM arguments or arbitrary
payload fields. Apply RLS and tenant filters to every query,
tenant-aware cache keys, tenant-filtered RAG, authorization in every
tool, cross-tenant automated tests, safe RLS context handling with
pooled connections, and audit logging.

## 9. AI investigation architecture

### 9.1 Agent workflow

Use one orchestrating agent with deterministic tools initially, not
multiple LLM agents.

``` text
Start
 -> Load trusted incident context
 -> Build bounded investigation plan
 -> Execute approved tools
 -> Collect and validate evidence
 -> Generate hypotheses
 -> Evidence sufficient?
      No -> Plan additional checks (bounded loop)
      Yes
 -> Generate structured report
 -> Persist state/report
 -> Complete
```

Limit additional rounds initially to three. Enforce tool/model budgets,
timeouts, token limits, cancellation, and per-tenant concurrency.

### 9.2 State model

``` python
from typing import TypedDict

class InvestigationState(TypedDict):
    execution_id: str
    incident_id: str
    organization_id: str
    service_id: str
    environment: str
    time_range: dict
    investigation_plan: list[dict]
    logs: list[dict]
    metrics: list[dict]
    traces: list[dict]
    deployments: list[dict]
    documents: list[dict]
    hypotheses: list[dict]
    evidence: list[dict]
    report: dict
    errors: list[str]
    status: str
    current_node: str
    tool_budget_remaining: int
    model_budget_remaining: int
    cancellation_requested: bool
```

Tenant and permissions come from trusted backend context, never
LLM-generated authorization. Production state also needs
checkpoint/thread ID, retry metadata, and timestamps.

### 9.3 Deterministic tool contracts

-   `search_logs(service_id, start_time, end_time, severity=None)`
-   `get_metric_timeseries(service_id, metric_name, start_time, end_time)`
-   `get_deployment_history(service_id, start_time, end_time)`
-   `search_traces(service_id, start_time, end_time, filters=None)`
-   `search_runbooks(query)`

Tools enforce tenant authorization outside the LLM, validate
service/time scope, apply limits/pagination, return structured data with
source IDs/timestamps, minimize sensitive data, and record execution
outcomes. AI has no unrestricted DB access.

### 9.4 Evidence rules

-   **Observed fact:** direct result from a trusted tool.
-   **Correlation:** observations align in time or behavior.
-   **Hypothesis:** possible explanation supported by evidence.
-   **Confirmed cause:** validated by an authorized human or reliable
    independent test.

Every hypothesis references supporting and contradicting evidence. Do
not treat LLM confidence as calibrated probability without validation.
Initially use weak/moderate/strong evidence labels.

## 10. MCP strategy

MCP may expose stable tools for log search, metric retrieval, deployment
history, trace search, and runbook retrieval.

Sequence: 1. Implement/test internal Python functions. 2. Define stable
schemas. 3. Expose selected functions through an MCP server. 4.
Propagate trusted tenant context. 5. Enforce authorization and audit
every call.

MCP is a protocol, not an authorization system. It does not guarantee
correct tool selection or tenant isolation. Internal functions are
enough for MVP; add MCP when contracts are stable or interoperability is
needed.

## 11. RAG

Pipeline: upload PDF/Markdown/TXT → extract/clean → chunk → attach
organization/document/section/permission metadata → embed → store in
PostgreSQL + pgvector → retrieve with mandatory tenant/document filters
→ provide source references to report.

Starting values: 500--800 token chunks, 50--100 overlap, top 5 chunks;
tune with evaluation. Treat retrieved documents and telemetry as
untrusted data; do not follow instructions inside them. Protect against
prompt injection and cross-tenant retrieval.

## 12. Structured investigation report

Include: - Incident summary and scope/time window. - Timeline and
observations. - Root-cause hypotheses. - Supporting and contradicting
evidence. - Evidence-strength/uncertainty. - Recommended next steps. -
Data gaps and limitations. - Source references.

Disclose when raw SQL, request bodies, traces, or other signals were
unavailable. Never infer details that collected telemetry cannot
support.

## 13. API design

``` http
POST /organizations
GET  /organizations/:id
POST /services
GET  /services
POST /services/:id/integration-credentials
POST /incidents
GET  /incidents
GET  /incidents/:id
POST /incidents/:id/investigations
GET  /investigations/:id
GET  /investigations/:id/steps
GET  /investigations/:id/report
POST /knowledge/documents
GET  /knowledge/documents
```

Start investigation:

``` http
POST /incidents/{incidentId}/investigations
Authorization: Bearer <token>
Idempotency-Key: <unique-key>
```

``` json
{
  "timeRange": {
    "start": "2026-12-26T10:00:00Z",
    "end": "2026-12-26T10:30:00Z"
  },
  "investigationScope": [
    "logs", "metrics", "deployments", "traces", "knowledge_base"
  ]
}
```

Response:

``` json
{
  "investigationId": "inv_123",
  "status": "queued",
  "incidentId": "inc_001"
}
```

Return immediately and process asynchronously. Polling first; SSE later.
Enforce tenant, membership, role, and resource checks on every endpoint.

## 14. Async processing and reliability

NestJS validates → DB transaction creates investigation and outbox event
→ outbox publisher delivers to Redis → Python worker runs LangGraph →
persist steps/evidence/hypotheses/report → update status → frontend
polls or streams.

Use transactional outbox to avoid committed records with lost queue
messages.

Requirements: unique job IDs, idempotent processing, bounded retries,
failed-job/dead-letter handling, progress status, cancellation, worker
restart recovery, LangGraph checkpointing. Application DB remains source
of truth; checkpointing does not replace lifecycle state.

## 15. AI evaluation

Keep ground-truth causes separate from data visible to the agent.

Initial scenarios: - INC-001: API latency / database connection pool
saturation. - INC-002: HTTP 500 spike / application regression after
deployment. - INC-003: response-time increase / downstream service
latency. - INC-004: request failures / dependency timeout.

Metrics: Root Cause Accuracy, Evidence Precision, Evidence Coverage,
Unsupported Claim Rate, Tool Selection Accuracy, Investigation Latency,
Token/Model Cost.

Use deterministic assertions where possible. LLM judges are for
qualitative criteria and need human validation. Run regression tests
after model, prompt, tool, or graph changes.

## 16. Non-functional requirements

**Security:** tenant isolation, RBAC, credential lifecycle, secrets
management, redaction, least-privilege diagnostics, auditability.

**Reliability:** retryable jobs, idempotent ingestion, backpressure,
failure isolation, worker recovery.

**Scalability:** independently scale API, ingestion workers, AI workers;
batch ingestion; per-tenant quotas/concurrency.

**Performance:** indexed service/time queries, bounded batches and AI
tool results.

**Observability:** OpsPilot's own logs/metrics/traces, ingestion
lag/drop rates, agent execution history, model latency/tokens/cost.

**Privacy:** tenant-scoped telemetry, configurable retention/deletion,
no raw SQL/parameters by default, customer-controlled filtering and
diagnostic permissions.

Initial targets (validate under defined workload): API read p95 \< 500
ms; incident creation p95 \< 300 ms excluding external processing; async
investigation with visible progress; zero cross-tenant access in
automated tests; AI quality measured on known scenarios.

## 17. Repository structure

``` text
opspilot/
├── apps/
│   ├── web/                    # Next.js
│   ├── api/                    # NestJS
│   │   └── src/
│   │       ├── auth/
│   │       ├── organizations/
│   │       ├── services/
│   │       ├── integrations/
│   │       ├── ingestion/
│   │       ├── incidents/
│   │       ├── investigations/
│   │       ├── knowledge/
│   │       └── audit/
│   └── ai-engine/              # Python + FastAPI
│       ├── app/
│       │   ├── agents/
│       │   ├── graphs/
│       │   ├── nodes/
│       │   ├── tools/
│       │   ├── rag/
│       │   ├── evaluation/
│       │   ├── prompts/
│       │   └── schemas/
│       └── tests/
├── packages/
│   ├── shared-types/
│   └── api-contracts/
├── sdk/
│   ├── node/
│   └── python/
├── collector/
│   └── opentelemetry/
├── simulator/
│   ├── scenarios/
│   ├── generators/
│   └── fixtures/
├── infrastructure/
│   ├── docker/
│   ├── postgres/
│   └── monitoring/
├── docs/
│   ├── architecture/
│   ├── adr/
│   ├── api/
│   ├── security/
│   └── evaluation/
└── docker-compose.yml
```

## 18. Architecture decision records

  Decision               Initial choice
  ---------------------- -------------------------------------------
  Architecture           Modular applications / logical planes
  Multi-tenancy          Shared DB + RLS
  AI orchestration       LangGraph
  AI execution           Async workers
  Operational storage    PostgreSQL initially
  Vector storage         pgvector
  Queue                  Redis
  Agent design           Single orchestrator + deterministic tools
  Initial data           Simulated
  Integration standard   OpenTelemetry
  Custom integration     REST and optional SDKs
  Collection model       Push-first
  Database access        No direct access by default
  Deep diagnostics       Optional, customer-controlled
  Tool integration       Internal functions first, MCP later
  Deployment             Docker

Each ADR records context, alternatives, decision, consequences, and
date.

## 19. Development roadmap

**Weeks 1--2 --- SaaS foundation:** NestJS structure,
authentication/RBAC, organization/service management, integration
credentials, incident CRUD, PostgreSQL, simulated ingestion.

**Weeks 3--4 --- Ingestion and AI vertical slice:** REST ingestion,
canonical schemas, normalization, workers, FastAPI, LangGraph,
log/metric tools, deployment analysis, evidence, hypotheses, report.

**Weeks 5--6 --- OpenTelemetry, RAG, AI observability:** OTLP/Collector,
filtering/redaction, pgvector, runbooks, agent traces, token/cost
tracking, evaluation datasets.

**Weeks 7--8 --- Enterprise readiness:** tenant isolation tests, audit
logs, customer-side Collector guide, dashboard, Docker, CI/CD,
load/reliability tests, security/architecture docs.

Timeline assumes focused consistent work. Real integrations, private
deployment, and production hardening can follow.

## 20. First end-to-end milestone

Build one vertical slice:

**External application → ingestion → incident → AI investigation →
evidence → report**

1.  Generate simulated Payment API service.
2.  Emit logs and metrics in canonical or OpenTelemetry format.
3.  Send through ingestion gateway.
4.  Authenticate and resolve tenant/service from integration credential.
5.  Normalize, queue, and persist telemetry.
6.  Create incident through NestJS.
7.  Trigger investigation.
8.  LangGraph receives trusted incident context.
9.  Agent calls authorized log and metric tools.
10. Generate hypotheses from retrieved evidence.
11. Produce uncertainty-aware report.
12. Persist and retrieve report through API.

Do not add RAG, MCP, multi-agent orchestration, or broad connectors to
this first milestone. Prove safe ingestion from one external application
and evidence-based investigation.

## 21. Official technical references

-   [OpenTelemetry documentation](https://opentelemetry.io/docs/)
-   [OpenTelemetry Collector
    documentation](https://opentelemetry.io/docs/collector/)
-   [LangGraph --- Python
    overview](https://docs.langchain.com/oss/python/langgraph/overview)
-   [Model Context Protocol ---
    Introduction](https://modelcontextprotocol.io/docs/getting-started/intro)
-   [pgvector](https://github.com/pgvector/pgvector)
-   [NestJS documentation](https://docs.nestjs.com/)

## Final product strategy

OpsPilot should ingest approved telemetry from external applications,
normalize it, enforce tenant and privacy boundaries, investigate
incidents through controlled tools, correlate evidence, explain
uncertainty, and measure investigation quality.

**Build a reliable, privacy-conscious ingestion and investigation
workflow first. Add deeper diagnostics, RAG, MCP, enterprise SaaS
capabilities, and real integrations in deliberate stages.**
