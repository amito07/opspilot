# Phase 10: Investigation Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. The native approach, as in Phases 7 to 9, unless the user chooses another. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An investigation looks at deployments and neighbouring services, chooses its own further checks, tries to disprove its explanation, and can state only what evidence supports.

**Architecture:** A LangGraph graph in the AI engine. Code makes the first look, the model chooses further checks from read-only tools, and rules in code decide which of its hypotheses stay and how strong they may be. Scope, budgets and labels are fixed in code, so the model can influence none of them. Admins declare which services depend on each other.

**Tech Stack:** What the repository has, plus `langgraph` 1.3 in the AI engine. `ChatOllama` stays.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`, sections 6, 9, 10 and 11

## What a trial showed

Before this plan, a throwaway script ran `qwen3.5:4b` on the seven scenarios, outside the project: three or four runs of each, and nine of INC-006, spread over the variants below. It shows what to build, and measures no quality.

| Tried | Result |
|---|---|
| The model starts with tools only | It never looked at the other service in INC-003 and INC-004 |
| Code makes a first look, then the model chooses | It looked at the other service each time |
| The model writes evidence labels freely | Whole sentences in place of labels, in all 12 answers that had a hypothesis |
| The answer's format allows only the labels that exist | No wrong label in 16 runs |
| INC-006 with "support must have changed" as a rule in code | No cause in 7 of 7 runs |
| The model checks its own draft (one run of 4 scenarios) | It looked further, but no first hypothesis got clearly better. Up to 8 seconds more |

A whole investigation took 3 to 17 seconds and at most about 6,000 tokens.

## Decisions to check

1. **No checkpoints, unlike the design.** They would let a retry go on in the middle. But an investigation takes seconds, and LangGraph's tables have no organization and no row-level security, so they would keep a copy of telemetry outside the tenant protection. A retry starts from the beginning, as today.
2. **The first look is fixed in code:** logs, metrics, deployments and dependencies of the incident's service. It is round 1 of 3. The model chooses in round 2, and in round 3 it must try to disprove its draft. The design demands round 3, but the trial did not show that it helps. It is built so that Phase 14 can measure it and one constant can switch it off.
3. **Support must have changed.** A hypothesis whose supporting evidence was all the same before the incident is dropped. The report says how many were dropped.
4. **Only weak hypotheses means `inconclusive`.** They are still shown. Today `inconclusive` means that there are none.
5. **Tools take no times.** The design lets the model ask for times and clamps them. Here every tool reads the whole window and the baseline, which leaves the model less to get wrong.
6. **Dependencies are context, not evidence.** They are settings without records behind them, so nothing can cite them.
7. **The budgets are constants in one place in the code,** not settings in `.env`. Nobody needs to change them yet.
8. **Follow-ups are included:** a new investigation with a parent and a note. This is the part to cut if you want a smaller phase, because nothing else here needs it. It is Task 6.

## Global Constraints

- New migration `0021`. Never edit `0001` to `0020`.
- Budgets: 3 rounds, 20 tool calls, 12 model calls, 100,000 tokens, 8 minutes. At most 5 tool calls in one answer of the model.
- No optional step starts or goes on after 3 minutes. The last answer then has the remaining 5, as today.
- When a budget runs out, the report is written from the evidence so far, and its data gaps say so.
- Strength is capped: `moderate` with one source (logs, metrics or deployments), `weak` if a deployment is the only support that changed, `moderate` if there is nothing to compare with.
- At most 8 items from one tool call and 30 in an investigation. What the model is sent is at most 10,000 bytes of data, because Ollama cuts longer prompts without an error.
- Organization, incident and environment are never parameters of a tool. A tool reads only the incident's service and its directly declared neighbours, in the environment with the same name.
- Telemetry, titles and notes are untrusted data, sent as JSON and never in the instructions.
- Logs, `investigation_steps` and `llm_calls` hold IDs, service names, codes, counts and times, never telemetry, a title, a note or a search text.
- No transaction is open during a model call. Every write starts with `lock_job`. Reading telemetry holds no lock on the investigation.
- LangSmith tracing stays off for the whole graph, not only for the model call.
- Every new route goes into `ROUTES`, every change by a person into the table in `audit.test.ts`, every new table into the isolation fixtures.
- Tests use the server on port 5435. The development database is the user's data: remove only what these scripts created.
- Per task, run only the named tests. The full `pnpm check`, the smoke tests and one independent review come at the end.
- If something outside this plan turns out to be big, stop and ask. Ask before merging. Never push.

## Review Focus

1. A real service with hundreds of log patterns and metrics, or messages in another script: the prompt stays within its limit, the changed evidence comes first, and the report says what was left out. (Task 3)
2. A log line that looks like an instruction, a tool result or an evidence label: it stays quoted text, and neither scope nor labels change. (Tasks 3 and 4)
3. A service without telemetry before the window, or one that went silent in it: the first is not taken for "everything is new", the second is reported. (Task 2)
4. The model never stops asking for tools, or repeats one call: the investigation still ends with a report. (Task 4)
5. A neighbour that has no environment of that name, or was removed from the dependencies during an investigation: a data gap, not a failure. (Task 3)

## Files

| File | Responsibility |
|---|---|
| `apps/api/migrations/0021_investigation_agent.sql` | The new tables, columns and grants |
| `apps/api/src/services/*`, `src/operator/*` | Declaring dependencies |
| `apps/ai-engine/app/evidence.py` | Queries that turn telemetry into evidence, with `changed` |
| `apps/ai-engine/app/tools.py` (new) | The five tools: their schemas, scope and limits |
| `apps/ai-engine/app/rules.py` (new) | Which hypotheses stay, and how strong. No I/O |
| `apps/ai-engine/app/agent.py` (new) | The graph, its state and the budgets |
| `apps/ai-engine/app/llm.py`, `ollama.py` | Prompts, answers and the two kinds of model call |
| `apps/ai-engine/app/investigation.py` | Start, run the agent, save |
| `apps/api/src/incidents/*` | Steps, timeline, follow-ups |

---

### Task 1: Migration, and declaring dependencies

**Files:** create `0021_investigation_agent.sql` and `apps/api/test/services/dependencies.test.ts`. Modify `src/database/schema.ts`, `src/services/*`, `src/audit/audit.ts`, `src/operator/*`, `simulator/load.mjs`, and the tests `auth/routes.ts`, `audit/audit.test.ts`, `isolation/fixtures.ts`, `operator/operator.test.ts`

**Interfaces:**
- `service_dependencies (organization_id, service_id, depends_on_id)`: unique, not on itself, composite foreign keys. The API may select, insert and delete; the worker may select.
- `investigation_steps (organization_id, investigation_id, attempt, position, kind, tool, service, status, evidence_count, started_at, finished_at)`. `kind` is `first_look`, `plan`, `tool`, `hypotheses`, `challenge` or `report`; `status` is `succeeded`, `failed` or `skipped`. Unique per investigation, attempt and position. The worker may insert and select, the API select.
- `llm_calls (organization_id, investigation_id, attempt, purpose, model, input_tokens, output_tokens, duration_ms, outcome)`. The worker may insert. `outcome` is `ok` or an error code.
- `investigation_evidence.source` also allows `deployments`.
- `investigations` gains `parent_investigation_id` (the same incident, by a composite foreign key) and `note` (1 to 500 characters, only with a parent). The API may insert both. The worker may also select `organization_id`, `id`, `hypothesis_id` and `decision` of `hypothesis_reviews`, not its note.
- `PUT /v1/services/:id/dependencies` with `{ "dependsOn": [service IDs] }`, at most 20, for admins. It replaces the list. Services answer with `dependsOn` and `usedBy`, each a list of `{ id, name }`.
- Audit action `service.dependencies_changed`, only if something changed.
- `pnpm operator set-dependencies --organization <ID> --service <name> --depends-on <names, separated by commas>`. The simulator uses it for INC-003 and INC-004.

- [ ] **Step 1: Write the failing tests.** Each role; replace, empty and repeat a list; itself, a double, 21 services, an unknown one and one of another organization are refused; both directions are shown; the audit entry; the operator command; the database refuses a parent from another incident and a note without a parent.
- [ ] **Step 2: Run them.** Expected: FAIL, with `404` for the route.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm db:test`, then `pnpm --filter @opspilot/api exec vitest run test/services test/auth test/audit test/isolation test/operator test/database test/simulator`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: declare which services depend on each other`.

---

### Task 2: Better evidence

**Files:** modify `app/evidence.py`, `app/investigation.py`, `tests/test_evidence.py`, `tests/test_investigation.py`, `tests/conftest.py`

**Interfaces:**

```python
@dataclass(frozen=True)
class Evidence:  # the label is given later, by the agent
    source: Literal["logs", "metrics", "deployments"]
    service: str
    summary: str
    excerpt: str | None
    query: dict[str, object]  # also names the service
    record_count: int
    source_ids: list[UUID]
    changed: bool | None  # None: the service sent nothing before the window
    first_at: datetime    # for the timeline
    key: str              # the same for the same finding, so that it is listed once

@dataclass(frozen=True)
class Found:
    items: list[Evidence]
    total: int  # before the limit

async def search_logs(connection, scope: Scope, contains: str | None = None) -> Found
async def list_metrics(connection, scope: Scope) -> Found
async def get_metric_timeseries(connection, scope: Scope, name: str) -> Found
async def get_deployment_history(connection, scope: Scope) -> Found
async def find_silence(connection, scope: Scope) -> Found
```

`Scope` gains `service: str`. These replace `collect_evidence`.

**What counts as changed:**
- A log pattern: an error or a fatal that is new; a warning that is new and came at least 3 times; or at least twice or at most half as often as before, with a difference of at least 3.
- A metric: its average (a delta: its total) differs by at least 20 %, its maximum is at least twice the earlier one, or the metric is new and not 0.
- A deployment inside the window, or up to the length of the baseline before it, but at least an hour. It always counts.
- Silence: nothing of a kind in the last quarter of the window, with at least 10 records in the baseline.

**Order:** changed first, then severity for logs or the size of the change for metrics, then count. Patterns are grouped by severity too. Metrics are grouped by `server.address` too, so that one slow dependency is not hidden in the average of all. `contains` is plain text of at most 100 characters, without regard to case, and searches every severity. A time series has at most 12 steps across baseline and window.

**Summaries** name the severity, the time of the first record and `same as before` where it applies. Messages in them are JSON strings, so a quote cannot end them.

- [ ] **Step 1: Write the failing tests.** One for each rule above, with values just below and at each limit. Also: one fatal is listed before 1,000 warnings; a message with quotes and a false count stays one string; `contains` with `%`, `_`, `'` and `\`; nothing before the window gives `None`, never `True` (Review Focus 3); other services, environments and organizations stay invisible in every function.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The investigation goes on with logs, metrics and deployments of its one service until Task 4.
- [ ] **Step 4: Run** `uv run --directory apps/ai-engine pytest tests/test_evidence.py tests/test_investigation.py`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(ai-engine): say what changed, and read deployments`.

---

### Task 3: Tools, rules and the model's answers

**Files:** create `app/tools.py`, `app/rules.py`, `tests/test_tools.py`, `tests/test_rules.py`. Modify `app/llm.py`, `app/ollama.py`, `tests/test_llm.py`, `tests/test_ollama.py`

**Interfaces:**

```python
# llm.py
@dataclass(frozen=True)
class ToolCall:
    name: str
    arguments: dict[str, object]  # not checked yet

@dataclass(frozen=True)
class Reply[T]:
    value: T
    input_tokens: int
    output_tokens: int

class LlmProvider(Protocol):
    is_test: bool
    model: str | None
    async def choose_checks(self, instructions: str, data: str, tools: list[dict[str, object]]) -> Reply[list[ToolCall]]
    async def analyze(self, instructions: str, data: str, schema: dict[str, object]) -> Reply[str]

def answer_schema(labels: list[str]) -> dict[str, object]  # citations are an enum of these labels

# tools.py
class Toolbox:
    gaps: list[str]
    def schemas(self) -> list[dict[str, object]]  # `service` is an enum of the names in scope
    async def run(self, call: ToolCall) -> ToolResult

async def open_toolbox(connection, incident_scope: Scope) -> Toolbox

@dataclass(frozen=True)
class ToolResult:
    found: Found
    problem: Literal["unknown_tool", "invalid_arguments", "out_of_scope", "too_slow"] | None

# rules.py
@dataclass(frozen=True)
class Judged:
    hypotheses: list[ModelHypothesis]
    dropped: int
    unknown_labels: bool

def judge(answer: ModelAnswer, evidence: Mapping[str, Evidence]) -> Judged
def is_conclusive(hypotheses: list[ModelHypothesis]) -> bool  # at least one moderate or strong
```

- The five tools have the design's names. Parameters: `service` everywhere, optionally `contains` for `search_logs`, and `name` for `get_metric_timeseries`.
- Each tool call runs in its own short transaction. One that takes more than 10 seconds gives `too_slow`, which becomes a data gap.
- A hypothesis that cites one label twice, or both for and against, is treated like one with an unknown label.
- The fake model lists the metrics of every service in scope once. Then it answers as today.
- Errors from `choose_checks` have the same codes as from `analyze`.

- [ ] **Step 1: Write the failing tests.**
  - Rules, as a table: invented, doubled and two-sided labels; support that did not change, with and without other support; each cap; a strength is never raised; an empty answer.
  - Tools: an argument named `organization_id` or `environment`, a service of another organization, an undeclared one and a neighbour's neighbour are refused, and no telemetry is read; both directions of a dependency work; a missing environment gives a gap (Review Focus 5).
  - Prompts: 30 items with the longest messages, also in Bengali and emoji, stay under 10,000 bytes, lose unchanged items first and say how many (Review Focus 1); instructions inside telemetry never reach the system message (Review Focus 2).
  - Ollama, against the local stub server: tools and schema are sent, tool calls and tokens are read, and a broken tool call gives `invalid_model_output`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run --directory apps/ai-engine pytest tests/test_tools.py tests/test_rules.py tests/test_llm.py tests/test_ollama.py`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(ai-engine): add tools with a fixed scope and rules for hypotheses`.

---

### Task 4: The agent

**Files:** create `app/agent.py`, `tests/test_agent.py`. Modify `pyproject.toml`, `uv.lock`, `app/investigation.py`, `app/worker.py`, `tests/test_investigation.py`, `tests/test_worker.py`, `tests/test_ollama.py`

**Interfaces:**

```python
@dataclass(frozen=True)
class Budgets:
    rounds: int = 3
    tool_calls: int = 20
    model_calls: int = 12
    tokens: int = 100_000
    optional_seconds: float = 180

@dataclass(frozen=True)
class Outcome:
    answer: ModelAnswer  # after the rules
    evidence: dict[str, Evidence]  # by label, in the order found
    data_gaps: list[str]
    model: str | None

async def run_agent(connection, job: Job, case: Case, provider: LlmProvider, budgets: Budgets = Budgets()) -> Outcome
```

`Case` holds the title, the scope and, from Task 6, the follow-up.

```text
first_look -> plan -> tools -> hypotheses -> challenge -> tools -> hypotheses -> report
```

- Without any evidence after the first look, no model is asked, as today.
- `plan` and `challenge` may choose nothing. If the checks after `challenge` find nothing new, the draft stands and is not written again. A draft without hypotheses is not challenged.
- Each prompt is built anew from the evidence so far, so it does not grow with the conversation.
- An answer with invalid JSON, or with an unknown label, gets one repair attempt that names the rule it broke, not its text. After that, wrong hypotheses are dropped. If no answer was ever readable, the attempt fails with `invalid_model_output`.
- A failure in `plan`, `challenge` or the second `hypotheses` does not fail the investigation: the report uses what is there and names the gap. Only `llm_unavailable` and `llm_model_missing` always fail the attempt.
- After each step, its rows in `investigation_steps` and `llm_calls` are saved in one transaction that starts with `lock_job`. This also notices a cancellation before the next tool. Evidence, hypotheses, report and audit entry are still saved together at the end.
- LangGraph's recursion limit is set above what the budgets allow, so that the budgets end a run and not LangGraph.

- [ ] **Step 1: Write the failing tests,** with a scripted model and the real database:
  - a full run: the order of the steps, each finding listed once, labels from `E1`, and a model that looks at the neighbour
  - invented evidence: repaired once, then dropped; nothing with an unknown label is ever saved
  - each budget on its own, set low; a model that always asks for more, 50 tools in one answer, and the same call again and again (Review Focus 4). Every one ends with a report that names the gap
  - optional steps end at their time limit although the model hangs, and the last answer is still written
  - a failure in each step; a cancellation between two tools; a lost lease; a second attempt has its own steps and one result
  - cancelling is not blocked while telemetry is read
  - with tracing and a proxy switched on by the environment, a whole run sends telemetry only to Ollama
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Add `langgraph` with `uv add`. Do not add its Postgres checkpointer.
- [ ] **Step 4: Run** the AI engine's tests in two processes: `tests/test_worker.py tests/test_investigation.py tests/test_agent.py`, and all others. Also `ruff` and `mypy`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(ai-engine): investigate with an agent`.

---

### Task 5: Report with a timeline, and the steps through the API

**Files:** modify `app/investigation.py`, `src/incidents/report.ts`, `investigations.controller.ts`, `investigations.service.ts`, `src/operator/main.ts`, `scripts/demo.mjs`, and the tests `report.test.ts`, `investigation-routes.test.ts`, `auth/routes.ts`, `test_investigation.py`

**Interfaces:**
- Report schema version 2 adds `timeline: [{ at, evidence, text }]`. Code builds it: deployments and everything that changed, by time of the first record, at most 20. Reports with version 1 stay readable and have an empty timeline.
- `GET /v1/investigations/:id/steps` for viewers: `{ attempt, steps: [{ position, kind, tool, service, status, evidenceCount, startedAt, finishedAt }] }`, of the newest attempt. It works while the investigation runs.
- `show-report` prints the timeline, and for `inconclusive` the sentence `The evidence does not clearly support a cause.` before any weak hypotheses. `--wait` waits up to 3 minutes instead of one. The demo's own limit rises to 4.

- [ ] **Step 1: Write the failing tests.** Both versions; a broken timeline is refused; hostile text in it stays on its line; steps of a running, a retried and another organization's investigation; each role.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @opspilot/api exec vitest run test/incidents test/auth test/operator test/isolation` and `uv run --directory apps/ai-engine pytest tests/test_investigation.py`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: show the timeline and the steps of an investigation`.

---

### Task 6: Follow-ups

**Files:** modify `investigations.controller.ts`, `investigations.service.ts`, `src/incidents/incidents.ts`, `app/investigation.py`, `app/agent.py`, `app/llm.py`, and their tests

**Interfaces:**
- `POST /v1/incidents/:id/investigations` also takes `parentInvestigationId` and `note`. The parent must belong to the incident and be `completed` or `inconclusive`, otherwise `409 parent_not_finished` (or `404` if it is not there). The note is scrubbed like a comment. An investigation answers with both.
- The same `Idempotency-Key` with another parent or note gives `409 idempotency_key_reused`.
- The model gets, as untrusted data: the note, the parent's hypotheses, and for each the newest decision of a person. A rejected one should not come back without new evidence. That is an instruction, not a rule in code.

- [ ] **Step 1: Write the failing tests.** The cases above; the note and a hidden instruction in it change neither scope nor budgets; a planted secret in a note is not stored; the audit entry does not hold the note.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `vitest run test/incidents test/audit test/isolation` and the tests of the agent and the investigation. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: follow up on an investigation`.

---

### Task 7: Prove it, document it, review it

**Files:** `scripts/smoke-agent.mjs`, `package.json`, `README.md`, `docs/sending-telemetry.md`, the design doc, `docs/TRACKER.md`

- [ ] **Step 1: Write `pnpm smoke:agent`.** It loads INC-002, INC-003 and INC-006 into a new organization and investigates them. It checks, with the real and the fake model: every citation is saved evidence of the same investigation; INC-002 has the deployment as evidence; INC-003 has evidence of `inventory-service`; every supporting list has something that changed; the steps and model calls stay within the budgets; logs of the AI engine hold no message. With the real model only: INC-006 is `inconclusive`. It removes what it stored.
- [ ] **Step 2: Document it.** README: dependencies, steps, timeline, follow-ups, what `inconclusive` means now, and the new command; the paragraph "OpsPilot cannot solve all of them yet" goes. Design: decisions 1 to 7. `sending-telemetry.md`: deployments are used now.
- [ ] **Step 3: Note the row counts of the development database** and back it up, then run `pnpm stack:up`. Expected: `0021` applied, same rows.
- [ ] **Step 4: Run the whole `pnpm check` on its own.** Expected: exit 0. Then all smoke tests and the demo, one after another. Expected: only `PASS` lines and no rows left behind.
- [ ] **Step 5: Run each scenario once with the real model** and write the results into the tracker next to those of Phase 8. This is no pass mark: Phase 14 measures quality. If a scenario got worse than in Phase 8, find out why before going on.
- [ ] **Step 6: Break one thing at a time on a copy** with its own `pnpm install`: the scope check, the rule about changed support, a strength cap, each budget, and tracing off. Expected: a test fails each time.
- [ ] **Step 7: Commit** as `feat: prove the agent on the running stack`.
- [ ] **Step 8: One independent review** of the whole branch, with the Review Focus above. Fix its critical and important findings, each with a test that failed first, and run `pnpm check` again.
- [ ] **Step 9: Set Phase 10 to 🟢** in the tracker with its proof, remove the leftovers of Phases 4, 8, 9 and 11 that are done, and add new ones. Commit, then ask about merging.

## Left for later phases

- **Phase 13:** showing steps, timeline and follow-ups. The screens for dependencies belong to Phase 12.
- **Phase 14:** whether the answers are right. The rules stop a cause without changed evidence, but not a wrong reading of evidence that did change, such as blaming more traffic.
- **Phase 15:** counters from `llm_calls`, and the purge must also cover notes and timelines.
- **Not planned:** baselines from the same time yesterday or last week. A daily peak can therefore look like a change.
