import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, TypedDict
from uuid import uuid4

from langgraph.graph import END, START, StateGraph
from langsmith import tracing_context
from psycopg import AsyncConnection
from pydantic import ValidationError

from app.evidence import Evidence, Found, Scope, describe_period
from app.job import Job, lock_job
from app.llm import (
    ANSWER_INSTRUCTIONS,
    CHALLENGE_INSTRUCTIONS,
    PLAN_INSTRUCTIONS,
    REPAIR_INSTRUCTIONS,
    LlmFailed,
    LlmProvider,
    ModelAnswer,
    Reply,
    ToolCall,
    answer_schema,
    build_data,
)
from app.rules import Judged, judge
from app.tenant import tenant_transaction
from app.tools import Toolbox, ToolResult, open_toolbox

MAX_EVIDENCE = 30
_MAX_CALLS_AT_ONCE = 5
# So that one with many connections leaves checks and room for evidence.
_MAX_CALLED_AT_FIRST = 3

# Explanations are sent along shortened, because the evidence has to fit into the prompt too.
_MAX_EXPLANATIONS = 3
_MAX_STATEMENT = 200

# Without the model there can be no better answer a moment later, and a person may have to act.
_FATAL = ("llm_unavailable", "llm_model_missing")

_NO_EVIDENCE = ModelAnswer(
    summary="No warnings, errors, metrics or deployments were found in the window.",
    hypotheses=[],
    next_steps=[
        "Check that the window covers the incident",
        "Check that the service sends telemetry",
    ],
)
_NOT_READ = "Not everything could be read in time, and the rest is empty."
_NONE_KEPT = "No explanation could be kept. The data gaps say why."
_NOTHING_CHANGED = "Nothing that changed during the incident explains it."
_NO_BASELINE = "The service sent no logs or metrics in the period before the window"


@dataclass(frozen=True)
class Budgets:
    """Limits of one attempt. The first look is round 1, and the check of the draft round 3."""

    rounds: int = 3
    tool_calls: int = 20
    model_calls: int = 12
    tokens: int = 100_000
    # After this, nothing starts or goes on but the one answer that the report needs.
    optional_seconds: float = 180


# Kept for that answer and its repair.
_RESERVED_MODEL_CALLS = 2
_RESERVED_TOKENS = 20_000


@dataclass(frozen=True)
class EarlierHypothesis:
    statement: str
    strength: str
    decision: str | None  # the newest of a person


@dataclass(frozen=True)
class FollowUp:
    """What a person asks for after an earlier investigation of the same incident."""

    note: str | None
    hypotheses: list[EarlierHypothesis]  # the strongest of the model first


@dataclass(frozen=True)
class Case:
    title: str
    scope: Scope
    follow_up: FollowUp | None = None


@dataclass(frozen=True)
class Outcome:
    answer: ModelAnswer  # after the rules
    evidence: dict[str, Evidence]  # by label, in the order found
    data_gaps: list[str]
    model: str | None  # the one that wrote the answer


class _State(TypedDict):
    round: int
    checks: list[ToolCall]
    found_new: bool


type _StepKind = Literal["first_look", "plan", "tool", "hypotheses", "challenge", "report"]
type _Purpose = Literal["plan", "hypotheses", "challenge", "repair"]


@dataclass(frozen=True)
class _ModelCall:
    purpose: _Purpose
    input_tokens: int | None
    output_tokens: int | None
    duration_ms: int
    outcome: str


@dataclass
class _Agent:
    connection: AsyncConnection[Any]
    job: Job
    case: Case
    provider: LlmProvider
    budgets: Budgets
    toolbox: Toolbox
    started: float = field(default_factory=time.monotonic)
    evidence: dict[str, Evidence] = field(default_factory=dict)
    draft: tuple[ModelAnswer, Judged] | None = None
    gaps: list[str] = field(default_factory=list)
    done: set[str] = field(default_factory=set)
    tool_calls: int = 0
    model_calls: int = 0
    tokens: int = 0
    left_out: int = 0
    findings: int = 0
    labels: int = 0
    was_too_slow: bool = False
    steps: int = 0
    run_id: str = field(default_factory=lambda: str(uuid4()))
    unsaved: list[_ModelCall] = field(default_factory=list)

    # The nodes of the graph.

    async def first_look(self, state: _State) -> _State:
        own = {"service": self.case.scope.service}
        for name in ("search_logs", "list_metrics", "get_deployment_history"):
            await self._run_tool(ToolCall(name, dict(own)), "first_look")
        started = time.monotonic()
        silence = await self.toolbox.check_silence()
        await self._add(ToolCall("find_silence", dict(own)), silence, "first_look", started)
        # The cause is often in there, and the model does not always think of looking.
        for name in self.toolbox.called_services()[:_MAX_CALLED_AT_FIRST]:
            await self._run_tool(ToolCall("list_metrics", {"service": name}), "first_look")
        if not self.toolbox.has_sent_before():
            self._note(_NO_BASELINE)
        return {"round": 1, "checks": [], "found_new": bool(self.evidence)}

    async def plan(self, state: _State) -> _State:
        checks = await self._choose_checks("plan", PLAN_INSTRUCTIONS)
        return {"round": state["round"] + 1, "checks": checks, "found_new": False}

    async def challenge(self, state: _State) -> _State:
        checks = await self._choose_checks("challenge", CHALLENGE_INSTRUCTIONS)
        return {"round": state["round"] + 1, "checks": checks, "found_new": False}

    async def run_checks(self, state: _State) -> _State:
        before = self.findings
        for check in state["checks"][:_MAX_CALLS_AT_ONCE]:
            if _key(check) in self.done:
                continue
            if self.tool_calls >= self.budgets.tool_calls:
                self._note("The investigation used all its checks before it was finished")
                break
            if self._optional_time() <= 0:
                self._note_time()
                break
            await self._run_tool(check, "tool")
        return {**state, "checks": [], "found_new": self.findings > before}

    async def form_hypotheses(self, state: _State) -> _State:
        is_optional = self.draft is not None
        if is_optional and not self._may_ask():
            await self._save("hypotheses", "skipped")
            return state
        started = time.monotonic()
        about = self._about()
        data, labels = build_data(about, self.evidence)
        self.left_out = len(self.evidence) - len(labels)
        schema = answer_schema(labels)

        async def ask(
            instructions: str, purpose: _Purpose, *, optional: bool
        ) -> ModelAnswer | None:
            reply = await self._ask(
                purpose,
                lambda: self.provider.analyze(instructions, data, schema),
                optional=optional,
                limited=is_optional,
            )
            return _read_answer(reply.value) if reply else None

        shown = {label: self.evidence[label] for label in labels}
        answer = await ask(ANSWER_INSTRUCTIONS, "hypotheses", optional=is_optional)
        if (answer is None or judge(answer, shown).needs_repair) and (
            self._may_ask() if is_optional else self.model_calls < self.budgets.model_calls
        ):
            # A failed repair must not cost what the first answer had.
            answer = await ask(REPAIR_INSTRUCTIONS, "repair", optional=True) or answer
        if answer:
            self.draft = (answer, judge(answer, shown))
        await self._save("hypotheses", "succeeded" if answer else "failed", started=started)
        if self.draft is None:
            raise LlmFailed("invalid_model_output")
        if answer is None:
            self._note("The model's last answer could not be used, so the one before it is shown")
        return state

    # The ways between them.

    def after_first_look(self, state: _State) -> str:
        if not self.evidence:
            return END
        return "plan" if self.budgets.rounds >= 2 else "form_hypotheses"

    def after_choosing(self, state: _State) -> str:
        if state["checks"]:
            return "run_checks"
        return END if self.draft else "form_hypotheses"

    def after_checks(self, state: _State) -> str:
        return "form_hypotheses" if state["found_new"] or self.draft is None else END

    def after_hypotheses(self, state: _State) -> str:
        if self.draft is None or not self.draft[1].hypotheses:
            return END
        return "challenge" if 2 <= state["round"] < self.budgets.rounds else END

    # What the nodes use.

    async def _choose_checks(
        self, kind: Literal["plan", "challenge"], instructions: str
    ) -> list[ToolCall]:
        if not self._may_ask():
            await self._save(kind, "skipped")
            return []
        started = time.monotonic()
        about = self._about()
        if self.draft:
            drafts = self.draft[1].hypotheses[:_MAX_EXPLANATIONS]
            about["explanations"] = [_shorten(draft.statement) for draft in drafts]
        data, _ = build_data(about, self.evidence)
        tools = self.toolbox.schemas()
        reply = await self._ask(
            kind,
            lambda: self.provider.choose_checks(instructions, data, tools),
            optional=True,
            limited=True,
        )
        if reply is None:
            self._note("The model could not choose further checks")
        await self._save(kind, "succeeded" if reply else "failed", started=started)
        return reply.value if reply else []

    async def _ask[T](
        self,
        purpose: _Purpose,
        call: Callable[[], Awaitable[Reply[T]]],
        *,
        optional: bool,
        limited: bool,
    ) -> Reply[T] | None:
        """Ask the model. Return None if the answer cannot be used but the work can go on.

        Without an optional answer it can always go on. A limited one may only take optional time.
        """
        started = time.monotonic()
        reply: Reply[T] | None = None
        outcome = "ok"
        self.model_calls += 1
        try:
            async with asyncio.timeout(
                max(self._optional_time(), 0) if limited else None
            ) as deadline:
                reply = await call()
        except TimeoutError:
            if not deadline.expired():
                raise  # not this limit, but an error that nobody expected
            outcome = "timeout"
            self._note_time()
        except LlmFailed as failure:
            outcome = failure.code
        self.unsaved.append(
            _ModelCall(
                purpose,
                reply.input_tokens if reply else None,
                reply.output_tokens if reply else None,
                round((time.monotonic() - started) * 1000),
                outcome,
            )
        )
        if reply:
            self.tokens += reply.input_tokens + reply.output_tokens
        elif outcome in _FATAL or not (optional or outcome == "invalid_model_output"):
            # The investigation fails, but what the call cost is still recorded.
            await self._save(_kind_of(purpose), "failed", started=started)
            raise LlmFailed(outcome)
        return reply

    async def _run_tool(self, call: ToolCall, kind: Literal["first_look", "tool"]) -> None:
        started = time.monotonic()
        self.done.add(_key(call))
        await self._add(call, await self.toolbox.run(call), kind, started)

    async def _add(
        self,
        call: ToolCall,
        result: ToolResult,
        kind: Literal["first_look", "tool"],
        started: float,
    ) -> None:
        """Take over what is new of a result, and save the step."""
        self.tool_calls += 1
        known = {item.key for item in self.evidence.values()}
        new = [item for item in result.found.items if item.key not in known]
        added = sum(self._take(item) for item in new)
        self.findings += added
        # Only names that this investigation may read, and never what the model wrote instead.
        is_known = result.problem in (None, "too_slow")
        service = str(call.arguments["service"]) if is_known else None
        if result.problem == "too_slow":
            self.was_too_slow = True
            self._note(f"{_TOOL_SUBJECTS[call.name]} of {service} took too long to read")
        elif is_known and "contains" not in call.arguments:
            self._note_cut(call.name, str(service), result.found)
        await self._save(
            kind,
            "failed" if result.problem else "succeeded",
            tool=None if result.problem == "unknown_tool" else call.name,
            service=service,
            evidence_count=added,
            started=started,
        )

    def _take(self, item: Evidence) -> bool:
        """Add a finding. Without room, one that changed replaces one that did not."""
        if len(self.evidence) >= MAX_EVIDENCE:
            self._note(
                f"Only {MAX_EVIDENCE} findings are included, those that changed before the others"
            )
            cited = {
                label
                for hypothesis in (self.draft[0].hypotheses if self.draft else [])
                for label in hypothesis.supports + hypothesis.contradicts
            }
            replaceable = [
                label
                for label, known in self.evidence.items()
                if known.changed is False and label not in cited
            ]
            if item.changed is False or not replaceable:
                return False
            del self.evidence[replaceable[-1]]
        self.labels += 1  # never used twice, because the draft may cite the earlier one
        self.evidence[f"E{self.labels}"] = item
        return True

    def _about(self) -> dict[str, object]:
        scope = self.case.scope
        about: dict[str, object] = {
            "title": self.case.title,
            "service": scope.service,
            "window": describe_period(scope.start, scope.end),
            "calls": [other.name for other in self.toolbox.neighbours if other.is_called],
            "called_by": [other.name for other in self.toolbox.neighbours if other.is_caller],
        }
        if follow_up := self.case.follow_up:
            about["follow_up"] = {
                "note": follow_up.note,
                "earlier_explanations": [
                    {
                        "statement": _shorten(earlier.statement),
                        "strength": earlier.strength,
                        "person": earlier.decision or "undecided",
                    }
                    for earlier in follow_up.hypotheses[:_MAX_EXPLANATIONS]
                ],
            }
        return about

    def _optional_time(self) -> float:
        return self.budgets.optional_seconds - (time.monotonic() - self.started)

    def _may_ask(self) -> bool:
        """Whether there is room for a call that the report can do without."""
        if self._optional_time() <= 0:
            self._note_time()
        elif (
            self.model_calls >= self.budgets.model_calls - _RESERVED_MODEL_CALLS
            or self.tokens >= self.budgets.tokens - _RESERVED_TOKENS
        ):
            self._note("The investigation used up what it may ask the model")
        else:
            return True
        return False

    def _note_time(self) -> None:
        self._note("The investigation ran out of time for further checks")

    def _note_cut(self, tool: str, service: str, found: Found) -> None:
        if found.total > len(found.items):
            self._note(
                f"Only {len(found.items)} of {found.total} {_TOOL_SUBJECTS[tool].lower()} of "
                f"{service} are included, those that changed most first"
            )

    def _note(self, gap: str) -> None:
        if gap not in self.gaps:
            self.gaps.append(gap)

    async def _save(
        self,
        kind: _StepKind,
        status: Literal["succeeded", "failed", "skipped"],
        *,
        tool: str | None = None,
        service: str | None = None,
        evidence_count: int | None = None,
        started: float | None = None,
    ) -> None:
        """Save a step and the model calls since the last one. Notices a cancellation too."""
        self.steps += 1
        seconds = time.monotonic() - started if started is not None else 0.0
        job = self.job
        async with tenant_transaction(self.connection, job.organization_id):
            await lock_job(self.connection, job)
            await self.connection.execute(
                "insert into investigation_steps (organization_id, investigation_id, run_id, "
                "attempt, position, kind, tool, service, status, evidence_count, started_at) "
                "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, "
                "now() - make_interval(secs => %s))",
                [
                    job.organization_id,
                    job.investigation_id,
                    self.run_id,
                    job.attempt,
                    self.steps,
                    kind,
                    tool,
                    service,
                    status,
                    evidence_count,
                    seconds,
                ],
            )
            for call in self.unsaved:
                await self.connection.execute(
                    "insert into llm_calls (organization_id, investigation_id, attempt, purpose, "
                    "model, input_tokens, output_tokens, duration_ms, outcome) "
                    "values (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                    [
                        job.organization_id,
                        job.investigation_id,
                        job.attempt,
                        call.purpose,
                        self.provider.model,
                        call.input_tokens,
                        call.output_tokens,
                        call.duration_ms,
                        call.outcome,
                    ],
                )
        self.unsaved.clear()

    async def finish(self) -> Outcome:
        gaps = [*self.toolbox.gaps, *self.gaps]
        if self.draft is None:
            await self._save("report", "succeeded")
            nothing = _NO_EVIDENCE
            if self.was_too_slow:
                nothing = nothing.model_copy(update={"summary": _NOT_READ})
            return Outcome(nothing, {}, gaps, None)
        answer, judged = self.draft
        if self.left_out:
            gaps.append(f"{self.left_out} findings did not fit into what the model reads")
        if judged.without_change:
            gaps.append(
                f"{_count(judged.without_change)} left out, because nothing that supports it "
                "had changed"
            )
        if judged.with_wrong_citations:
            gaps.append(
                f"{_count(judged.with_wrong_citations)} left out, because it cited evidence wrongly"
            )
        if judged.with_late_deployment:
            gaps.append(
                f"{_count(judged.with_late_deployment)} rated weak, because what supports it began "
                "before the deployment"
            )
        changes: dict[str, object] = {"hypotheses": judged.hypotheses}
        if answer.hypotheses and not judged.hypotheses:
            # The summary would still tell what was just left out.
            changes["summary"] = _NONE_KEPT if judged.with_wrong_citations else _NOTHING_CHANGED
        await self._save("report", "succeeded")
        return Outcome(answer.model_copy(update=changes), self.evidence, gaps, self.provider.model)


_TOOL_SUBJECTS = {
    "search_logs": "Log patterns",
    "list_metrics": "Metrics",
    "get_metric_timeseries": "Metric series",
    "get_deployment_history": "Deployments",
    "find_silence": "The last records",
}


def _shorten(statement: str) -> str:
    is_short = len(statement) <= _MAX_STATEMENT
    return statement if is_short else statement[: _MAX_STATEMENT - 1] + "…"


def _count(number: int) -> str:
    return "1 explanation was" if number == 1 else f"{number} explanations were"


def _kind_of(purpose: _Purpose) -> _StepKind:
    match purpose:
        case "plan" | "challenge":
            return purpose
        case _:
            return "hypotheses"


def _key(call: ToolCall) -> str:
    return repr((call.name, sorted((name, repr(value)) for name, value in call.arguments.items())))


def _read_answer(text: str) -> ModelAnswer | None:
    try:
        return ModelAnswer.model_validate_json(text)
    except ValidationError:
        return None


async def run_agent(
    connection: AsyncConnection[Any],
    job: Job,
    case: Case,
    provider: LlmProvider,
    budgets: Budgets | None = None,
) -> Outcome:
    """Investigate. Raise LlmFailed without an answer, and LeaseLost if the job is gone.

    Nothing of the result is saved here, only the steps and what the model calls cost. No
    transaction is open while the model works.
    """
    toolbox = await open_toolbox(connection, case.scope)
    agent = _Agent(connection, job, case, provider, budgets or Budgets(), toolbox)
    graph = StateGraph(_State)
    graph.add_node("first_look", agent.first_look)
    graph.add_node("plan", agent.plan)
    graph.add_node("run_checks", agent.run_checks)
    graph.add_node("form_hypotheses", agent.form_hypotheses)
    graph.add_node("challenge", agent.challenge)
    graph.add_edge(START, "first_look")
    graph.add_conditional_edges("first_look", agent.after_first_look)
    graph.add_conditional_edges("plan", agent.after_choosing)
    graph.add_conditional_edges("challenge", agent.after_choosing)
    graph.add_conditional_edges("run_checks", agent.after_checks)
    graph.add_conditional_edges("form_hypotheses", agent.after_hypotheses)
    state: _State = {"round": 0, "checks": [], "found_new": False}
    # If the environment asks for it, LangSmith would be sent the state of every node.
    with tracing_context(enabled=False):
        await graph.compile().ainvoke(state, {"recursion_limit": 25})
    return await agent.finish()
