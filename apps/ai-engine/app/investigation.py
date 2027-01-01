from typing import Any
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from app.agent import Budgets, Case, EarlierHypothesis, FollowUp, Outcome, run_agent
from app.evidence import Evidence, Scope, describe_period, utc_text
from app.job import Job, lock_job, lock_unfinished
from app.llm import LlmFailed, LlmProvider, ModelAnswer, ModelHypothesis
from app.rules import is_conclusive
from app.tenant import tenant_transaction

REPORT_SCHEMA_VERSION = 2
_MAX_TIMELINE = 20

_NOT_COLLECTED = ["Traces are not collected", "SQL is not collected"]


class InvestigationFailed(Exception):
    """An expected failure. The code is stored and shown, so it never holds any content."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


async def investigate(
    connection: AsyncConnection[Any],
    job: Job,
    provider: LlmProvider,
    budgets: Budgets | None = None,
) -> str:
    """Run an investigation, save the result and return its status.

    After an error nothing of the result is saved, and `fail_investigation` or `retry_later` should
    follow.
    """
    async with tenant_transaction(connection, job.organization_id):
        case = await _start(connection, job)
    try:
        outcome = await run_agent(connection, job, case, provider, budgets)
    except LlmFailed as failure:
        raise InvestigationFailed(failure.code) from None

    status = "completed" if is_conclusive(outcome.answer.hypotheses) else "inconclusive"
    summaries = {label: _summary(case, item) for label, item in outcome.evidence.items()}
    report = _build_report(case, outcome, summaries, provider.is_test)
    async with tenant_transaction(connection, job.organization_id):
        # First, so that nothing is saved by a worker that has lost the job in the meantime.
        await lock_job(connection, job)
        await _save_result(connection, job, outcome.evidence, summaries, outcome.answer, report)
        await _finish(connection, job, status, None)
    return status


async def fail_investigation(
    connection: AsyncConnection[Any], job: Job, error_code: str
) -> tuple[str, str | None]:
    """End an unfinished investigation as failed. Return the status and error code it has now."""
    async with tenant_transaction(connection, job.organization_id):
        if end := await lock_unfinished(connection, job):
            return end
        await _finish(connection, job, "failed", error_code)
    return "failed", error_code


async def _start(connection: AsyncConnection[Any], job: Job) -> Case:
    await lock_job(connection, job)
    # It runs already if the worker that had it was lost.
    cursor = await connection.execute(
        "update investigations v "
        "set status = 'running', error_code = null, started_at = coalesce(v.started_at, now()) "
        "from incidents i join services s on s.organization_id = i.organization_id "
        "and s.id = i.service_id "
        "where v.organization_id = %s and v.id = %s and v.status in ('queued', 'running') "
        "and i.organization_id = v.organization_id and i.id = v.incident_id "
        "returning i.title, i.service_id, i.environment_id, s.name, i.window_start, i.window_end, "
        "v.parent_investigation_id, v.note",
        [job.organization_id, job.investigation_id],
    )
    row = await cursor.fetchone()
    if row is None:
        raise RuntimeError("The investigation has ended, but its job has not")
    title, service_id, environment_id, service, start, end, parent_id, note = row
    scope = Scope(job.organization_id, service_id, environment_id, service, start, end)
    if parent_id is None:
        return Case(title, scope)
    cursor = await connection.execute(
        "select h.statement, h.strength, (select r.decision from hypothesis_reviews r "
        "  where r.organization_id = h.organization_id and r.hypothesis_id = h.id "
        "  order by r.id desc limit 1) "
        "from investigation_hypotheses h "
        "where h.organization_id = %s and h.investigation_id = %s order by h.position",
        [job.organization_id, parent_id],
    )
    earlier = [EarlierHypothesis(*values) for values in await cursor.fetchall()]
    return Case(title, scope, FollowUp(note, earlier))


def _build_report(
    case: Case, outcome: Outcome, summaries: dict[str, str], is_test: bool
) -> dict[str, object]:
    """Return what apps/api/src/incidents/report.ts reads."""
    changes = [(label, item) for label, item in outcome.evidence.items() if item.changed]
    changes.sort(key=lambda change: change[1].first_at)
    return {
        "testOutput": is_test,
        "model": outcome.model,
        "summary": outcome.answer.summary,
        "window": describe_period(case.scope.start, case.scope.end),
        "observations": [
            {"evidence": label, "text": summary} for label, summary in summaries.items()
        ],
        "nextSteps": outcome.answer.next_steps,
        "dataGaps": [*_NOT_COLLECTED, *outcome.data_gaps],
        "timeline": [
            {"at": utc_text(item.first_at), "evidence": label, "text": summaries[label]}
            for label, item in changes[:_MAX_TIMELINE]
        ],
    }


def _summary(case: Case, item: Evidence) -> str:
    """The summary, which only names a service that is not the incident's."""
    is_own = item.service == case.scope.service
    return item.summary if is_own else f"{item.service}: {item.summary}"


async def _finish(
    connection: AsyncConnection[Any], job: Job, status: str, error_code: str | None
) -> None:
    """End the investigation and its job, and record it. The job must be locked."""
    cursor = await connection.execute(
        "update investigations set status = %s, error_code = %s, finished_at = now() "
        "where organization_id = %s and id = %s returning incident_id",
        [status, error_code, job.organization_id, job.investigation_id],
    )
    row = await cursor.fetchone()
    if row is None:
        raise RuntimeError("No such investigation")
    await connection.execute(
        "update jobs set status = %s, finished_at = now(), lease_token = null, "
        "lease_expires_at = null where organization_id = %s and investigation_id = %s",
        [
            "failed" if status == "failed" else "succeeded",
            job.organization_id,
            job.investigation_id,
        ],
    )
    details = {"status": status, **({"errorCode": error_code} if error_code else {})}
    await connection.execute(
        "insert into audit_events "
        "(organization_id, actor_type, action, target_id, incident_id, details) "
        "values (%s, 'system', 'investigation.finished', %s, %s, %s)",
        [job.organization_id, job.investigation_id, row[0], Jsonb(details)],
    )


async def _save_result(
    connection: AsyncConnection[Any],
    job: Job,
    evidence: dict[str, Evidence],
    summaries: dict[str, str],
    answer: ModelAnswer,
    report: dict[str, object],
) -> None:
    organization_id, investigation_id = job.organization_id, job.investigation_id
    evidence_ids: dict[str, UUID] = {}
    for label, item in evidence.items():
        evidence_ids[label] = await _insert(
            connection,
            "insert into investigation_evidence (organization_id, investigation_id, label, source, "
            "summary, excerpt, query, record_count, source_ids) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s) returning id",
            [
                organization_id,
                investigation_id,
                label,
                item.source,
                summaries[label],
                item.excerpt,
                Jsonb(item.query),
                item.record_count,
                item.source_ids,
            ],
        )
    for position, hypothesis in enumerate(answer.hypotheses, 1):
        hypothesis_id = await _insert(
            connection,
            "insert into investigation_hypotheses "
            "(organization_id, investigation_id, position, statement, strength) "
            "values (%s, %s, %s, %s, %s) returning id",
            [
                organization_id,
                investigation_id,
                position,
                hypothesis.statement,
                hypothesis.strength,
            ],
        )
        for label, relation in _citations(hypothesis):
            await connection.execute(
                "insert into hypothesis_evidence "
                "(organization_id, investigation_id, hypothesis_id, evidence_id, relation) "
                "values (%s, %s, %s, %s, %s)",
                [organization_id, investigation_id, hypothesis_id, evidence_ids[label], relation],
            )
    await connection.execute(
        "insert into investigation_reports "
        "(organization_id, investigation_id, schema_version, content) values (%s, %s, %s, %s)",
        [organization_id, investigation_id, REPORT_SCHEMA_VERSION, Jsonb(report)],
    )


def _citations(hypothesis: ModelHypothesis) -> list[tuple[str, str]]:
    return [(label, "supports") for label in hypothesis.supports] + [
        (label, "contradicts") for label in hypothesis.contradicts
    ]


async def _insert(connection: AsyncConnection[Any], statement: str, values: list[object]) -> UUID:
    cursor = await connection.execute(statement, values)
    row = await cursor.fetchone()
    if row is None:
        raise RuntimeError("Nothing was inserted")
    new_id: UUID = row[0]
    return new_id
