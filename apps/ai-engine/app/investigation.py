from dataclasses import dataclass
from typing import Any
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from app.evidence import (
    CollectedEvidence,
    Evidence,
    Scope,
    collect_evidence,
    describe_period,
    has_baseline,
)
from app.llm import LlmFailed, LlmProvider, ModelAnswer, ModelHypothesis, build_prompt
from app.tenant import tenant_transaction

REPORT_SCHEMA_VERSION = 1

_NOT_COLLECTED = ["Traces are not collected", "SQL is not collected"]
_NO_BASELINE = "The service sent no logs or metrics in the period before the window"

_WITHOUT_EVIDENCE = ModelAnswer(
    summary="No warnings, errors or metrics were found in the window.",
    hypotheses=[],
    next_steps=[
        "Check that the window covers the incident",
        "Check that the service sends telemetry",
    ],
)


class InvestigationFailed(Exception):
    """An expected failure. The code is stored and shown, so it never holds any content."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class _Findings:
    title: str
    scope: Scope
    evidence: list[Evidence]
    data_gaps: list[str]


async def investigate(
    connection: AsyncConnection[Any],
    organization_id: UUID,
    investigation_id: UUID,
    provider: LlmProvider,
) -> str:
    """Run a queued investigation whose job is claimed, save the result and return its status.

    After an error nothing of the result is saved, and `fail_investigation` should follow.
    """
    async with tenant_transaction(connection, organization_id):
        findings = await _start(connection, organization_id, investigation_id)

    # No transaction is open here, because a model can take minutes.
    answer = _WITHOUT_EVIDENCE
    model = None  # the one that wrote the report
    if findings.evidence:
        prompt = build_prompt(findings.title, findings.scope, findings.evidence)
        try:
            text = await provider.analyze(*prompt)
        except LlmFailed as failure:
            raise InvestigationFailed(failure.code) from None
        answer = _check_answer(text, findings.evidence)
        model = provider.model

    status = "completed" if answer.hypotheses else "inconclusive"
    report = _build_report(findings, answer, provider.is_test, model)
    async with tenant_transaction(connection, organization_id):
        # First, so that nothing is saved for an investigation that has ended in the meantime.
        await _finish(connection, organization_id, investigation_id, status)
        await _save_result(
            connection, organization_id, investigation_id, findings.evidence, answer, report
        )
    return status


async def fail_investigation(
    connection: AsyncConnection[Any], organization_id: UUID, investigation_id: UUID, error_code: str
) -> tuple[str, str | None]:
    """End an unfinished investigation as failed. Return the status and error code it has now.

    A result can be saved although its COMMIT seemed to fail. Such an investigation stays as it is.
    """
    async with tenant_transaction(connection, organization_id):
        cursor = await connection.execute(
            "update investigations set status = 'failed', error_code = %s, finished_at = now() "
            "where organization_id = %s and id = %s and status in ('queued', 'running') "
            "returning incident_id",
            [error_code, organization_id, investigation_id],
        )
        changed = await cursor.fetchone()
        if changed:
            details = {"status": "failed", "errorCode": error_code}
            await _record_end(connection, organization_id, investigation_id, changed[0], details)
        cursor = await connection.execute(
            "select status, error_code from investigations where organization_id = %s and id = %s",
            [organization_id, investigation_id],
        )
        row = await cursor.fetchone()
        if row is None:
            raise RuntimeError("No such investigation")
        await _finish_job(connection, organization_id, investigation_id, row[0])
    return row[0], row[1]


async def _start(
    connection: AsyncConnection[Any], organization_id: UUID, investigation_id: UUID
) -> _Findings:
    cursor = await connection.execute(
        "update investigations v set status = 'running', started_at = now() from incidents i "
        "where v.organization_id = %s and v.id = %s and v.status = 'queued' "
        "and i.organization_id = v.organization_id and i.id = v.incident_id "
        "returning i.title, i.service_id, i.environment_id, i.window_start, i.window_end",
        [organization_id, investigation_id],
    )
    row = await cursor.fetchone()
    if row is None:
        raise RuntimeError("The investigation is not queued")
    title, service_id, environment_id, start, end = row
    scope = Scope(organization_id, service_id, environment_id, start, end)
    collected = await collect_evidence(connection, scope)
    data_gaps = [*_NOT_COLLECTED, *_describe_cuts(collected)]
    if not await has_baseline(connection, scope):
        data_gaps.append(_NO_BASELINE)
    return _Findings(title, scope, collected.items, data_gaps)


def _describe_cuts(collected: CollectedEvidence) -> list[str]:
    patterns = sum(item.source == "logs" for item in collected.items)
    metrics = len(collected.items) - patterns
    cuts = []
    if patterns < collected.pattern_count:
        cuts.append(
            f"Only the {patterns} most frequent of {collected.pattern_count} log patterns "
            "are included"
        )
    if metrics < collected.metric_count:
        cuts.append(
            f"Only {metrics} of {collected.metric_count} metrics are included, "
            "those with the largest change first"
        )
    return cuts


def _check_answer(text: str, evidence: list[Evidence]) -> ModelAnswer:
    try:
        answer = ModelAnswer.model_validate_json(text)
    except ValidationError:
        raise InvestigationFailed("invalid_model_output") from None
    known = {item.label for item in evidence}
    for hypothesis in answer.hypotheses:
        cited = hypothesis.supports + hypothesis.contradicts
        if len(set(cited)) < len(cited) or not known.issuperset(cited):
            raise InvestigationFailed("invalid_model_output")
    return answer


def _build_report(
    findings: _Findings, answer: ModelAnswer, is_test: bool, model: str | None
) -> dict[str, object]:
    """Return what apps/api/src/incidents/report.ts reads."""
    return {
        "testOutput": is_test,
        "model": model,
        "summary": answer.summary,
        "window": describe_period(findings.scope.start, findings.scope.end),
        "observations": [
            {"evidence": item.label, "text": item.summary} for item in findings.evidence
        ],
        "nextSteps": answer.next_steps,
        "dataGaps": findings.data_gaps,
    }


async def _finish(
    connection: AsyncConnection[Any], organization_id: UUID, investigation_id: UUID, status: str
) -> None:
    cursor = await connection.execute(
        "update investigations set status = %s, finished_at = now() "
        "where organization_id = %s and id = %s and status = 'running' returning incident_id",
        [status, organization_id, investigation_id],
    )
    changed = await cursor.fetchone()
    if changed is None:
        raise RuntimeError("The investigation is no longer running")
    if not await _finish_job(connection, organization_id, investigation_id, status):
        raise RuntimeError("The job is not running")
    await _record_end(connection, organization_id, investigation_id, changed[0], {"status": status})


async def _record_end(
    connection: AsyncConnection[Any],
    organization_id: UUID,
    investigation_id: UUID,
    incident_id: UUID,
    details: dict[str, str],
) -> None:
    """Add an entry to the audit log, in the transaction that ends the investigation."""
    await connection.execute(
        "insert into audit_events "
        "(organization_id, actor_type, action, target_id, incident_id, details) "
        "values (%s, 'system', 'investigation.finished', %s, %s, %s)",
        [organization_id, investigation_id, incident_id, Jsonb(details)],
    )


async def _finish_job(
    connection: AsyncConnection[Any],
    organization_id: UUID,
    investigation_id: UUID,
    investigation_status: str,
) -> bool:
    """End the job to match its investigation. Return whether it was running."""
    succeeded = investigation_status in ("completed", "inconclusive")
    cursor = await connection.execute(
        "update jobs set status = %s, finished_at = now() "
        "where organization_id = %s and investigation_id = %s and status = 'running'",
        ["succeeded" if succeeded else "failed", organization_id, investigation_id],
    )
    return cursor.rowcount == 1


async def _save_result(
    connection: AsyncConnection[Any],
    organization_id: UUID,
    investigation_id: UUID,
    evidence: list[Evidence],
    answer: ModelAnswer,
    report: dict[str, object],
) -> None:
    evidence_ids: dict[str, UUID] = {}
    for item in evidence:
        evidence_ids[item.label] = await _insert(
            connection,
            "insert into investigation_evidence (organization_id, investigation_id, label, source, "
            "summary, excerpt, query, record_count, source_ids) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s) returning id",
            [
                organization_id,
                investigation_id,
                item.label,
                item.source,
                item.summary,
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
