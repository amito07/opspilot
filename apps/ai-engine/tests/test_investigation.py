import json
from uuid import UUID

import psycopg
import pytest
from conftest import BEFORE
from psycopg.pq import TransactionStatus

from app.investigation import InvestigationFailed, fail_investigation, investigate
from app.llm import FakeProvider, LlmFailed

pytestmark = pytest.mark.anyio

SECRET = "secret-telemetry"
WINDOW = {"from": "2026-12-29T10:00:00Z", "to": "2026-12-29T10:30:00Z"}
NOT_COLLECTED = ["Traces are not collected", "SQL is not collected"]
NOTHING_BEFORE = "The service sent no logs or metrics in the period before the window"
RESULT_TABLES = (
    "investigation_evidence",
    "investigation_hypotheses",
    "hypothesis_evidence",
    "investigation_reports",
)


class StubProvider:
    is_test = False
    model = "qwen3.5:4b"

    def __init__(self, answer: str) -> None:
        self.answer = answer
        self.calls: list[str] = []

    async def analyze(self, instructions: str, data: str) -> str:
        self.calls.append(data)
        return self.answer


def hypothesis(**changes: object) -> dict[str, object]:
    return {
        "statement": "The pool is too small",
        "strength": "moderate",
        "supports": ["E1"],
        "contradicts": [],
        **changes,
    }


def answer_with(*hypotheses: dict[str, object], **changes: object) -> str:
    return json.dumps(
        {
            "summary": "The pool ran empty",
            "hypotheses": hypotheses,
            "next_steps": ["Check the pool size"],
            **changes,
        }
    )


def audit_entries(telemetry, investigation_id: UUID) -> list[tuple[object, ...]]:
    """The entries of the incident, and whether each names the investigation as its target."""
    return telemetry.admin.execute(
        "select a.actor_type, a.actor_id, a.action, a.target_id = v.id, a.details "
        "from investigations v join audit_events a "
        "on a.organization_id = v.organization_id and a.incident_id = v.incident_id "
        "where v.id = %s order by a.id",
        [investigation_id],
    ).fetchall()


def finished(**details: str) -> tuple[object, ...]:
    return ("system", None, "investigation.finished", True, details)


async def claim(worker: psycopg.AsyncConnection) -> None:
    await worker.execute("select from app.claim_job()")


def report_of(telemetry, investigation_id: UUID) -> dict[str, object]:
    [(version, content)] = telemetry.saved(
        "investigation_reports", "schema_version, content", investigation_id
    )
    assert version == 1
    return content


def assert_nothing_saved(telemetry, investigation_id: UUID) -> None:
    for table in RESULT_TABLES:
        assert telemetry.saved(table, "id", investigation_id) == []


async def test_saves_evidence_hypotheses_links_and_report(worker, telemetry):
    log_id = telemetry.log("pool empty after 31 ms")
    telemetry.log("pool empty after 5 ms", BEFORE)
    metric_id = telemetry.metric("latency", 40)
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    provider = StubProvider(
        answer_with(
            hypothesis(contradicts=["E2"]),
            hypothesis(statement="A slow query", strength="weak", supports=["E2", "E1"]),
        )
    )

    status = await investigate(worker, telemetry.place.organization_id, investigation_id, provider)

    assert status == "completed"
    assert telemetry.status(investigation_id) == ("completed", None, "succeeded")
    assert json.loads(provider.calls[0])["title"] == "Checkout is slow"
    evidence = telemetry.saved(
        "investigation_evidence",
        "label, source, summary, excerpt, record_count, source_ids, query->'window'",
        investigation_id,
    )
    log_summary = '1 x "pool empty after # ms", 1 before'
    metric_summary = "latency (gauge): average 40 ms, maximum 40 ms, no earlier values"
    assert evidence == [
        ("E1", "logs", log_summary, "pool empty after 31 ms", 1, [log_id], WINDOW),
        ("E2", "metrics", metric_summary, None, 1, [metric_id], WINDOW),
    ]
    assert telemetry.saved(
        "investigation_hypotheses", "position, statement, strength", investigation_id
    ) == [(1, "The pool is too small", "moderate"), (2, "A slow query", "weak")]
    links = telemetry.admin.execute(
        "select h.position, e.label, l.relation from hypothesis_evidence l "
        "join investigation_hypotheses h on h.id = l.hypothesis_id "
        "join investigation_evidence e on e.id = l.evidence_id "
        "where l.investigation_id = %s order by 1, 2",
        [investigation_id],
    ).fetchall()
    assert links == [
        (1, "E1", "supports"),
        (1, "E2", "contradicts"),
        (2, "E1", "supports"),
        (2, "E2", "supports"),
    ]
    assert report_of(telemetry, investigation_id) == {
        "testOutput": False,
        "model": "qwen3.5:4b",
        "summary": "The pool ran empty",
        "window": WINDOW,
        "observations": [
            {"evidence": "E1", "text": log_summary},
            {"evidence": "E2", "text": metric_summary},
        ],
        "nextSteps": ["Check the pool size"],
        "dataGaps": NOT_COLLECTED,
    }
    [(times_are_set,)] = telemetry.admin.execute(
        "select v.started_at <= v.finished_at and j.started_at <= j.finished_at "
        "from investigations v join jobs j on j.investigation_id = v.id where v.id = %s",
        [investigation_id],
    ).fetchall()
    assert times_are_set


async def test_is_inconclusive_without_telemetry(worker, telemetry):
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    provider = StubProvider("never asked")

    status = await investigate(worker, telemetry.place.organization_id, investigation_id, provider)

    assert status == "inconclusive"
    assert provider.calls == []
    assert telemetry.status(investigation_id) == ("inconclusive", None, "succeeded")
    assert telemetry.saved("investigation_evidence", "id", investigation_id) == []
    assert telemetry.saved("investigation_hypotheses", "id", investigation_id) == []
    assert report_of(telemetry, investigation_id) == {
        "testOutput": False,
        "model": None,  # it was never asked
        "summary": "No warnings, errors or metrics were found in the window.",
        "window": WINDOW,
        "observations": [],
        "nextSteps": [
            "Check that the window covers the incident",
            "Check that the service sends telemetry",
        ],
        "dataGaps": [*NOT_COLLECTED, NOTHING_BEFORE],
    }


async def test_is_inconclusive_when_the_model_has_no_hypothesis(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)

    status = await investigate(
        worker, telemetry.place.organization_id, investigation_id, StubProvider(answer_with())
    )

    assert status == "inconclusive"
    assert telemetry.status(investigation_id) == ("inconclusive", None, "succeeded")
    assert telemetry.saved("investigation_evidence", "label", investigation_id) == [("E1",)]
    assert report_of(telemetry, investigation_id)["summary"] == "The pool ran empty"


@pytest.mark.parametrize(
    ("before", "is_gap"), [(None, True), ("elsewhere", True), ("log", False), ("metric", False)]
)
async def test_names_a_baseline_without_telemetry_as_a_gap(worker, telemetry, before, is_gap):
    telemetry.log("pool empty")
    if before == "elsewhere":
        for place in telemetry.elsewhere:
            telemetry.log("fine", BEFORE, place=place)
    elif before == "log":
        telemetry.log("fine", BEFORE, severity="INFO")  # not evidence, but the service was there
    elif before == "metric":
        telemetry.metric("latency", 1, BEFORE)
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    await investigate(worker, telemetry.place.organization_id, investigation_id, FakeProvider())
    expected = [*NOT_COLLECTED, NOTHING_BEFORE] if is_gap else NOT_COLLECTED
    assert report_of(telemetry, investigation_id)["dataGaps"] == expected


CUT_LOGS = "Only the 5 most frequent of 6 log patterns are included"
CUT_METRICS = "Only 5 of 7 metrics are included, those with the largest change first"


@pytest.mark.parametrize(
    ("patterns", "metrics", "gaps"),
    [
        (5, 5, []),
        (6, 5, [CUT_LOGS]),
        (5, 7, [CUT_METRICS]),
        (6, 7, [CUT_LOGS, CUT_METRICS]),
        (6, 0, [CUT_LOGS]),
        (0, 7, [CUT_METRICS]),
    ],
)
async def test_names_evidence_that_was_cut_as_a_gap(worker, telemetry, patterns, metrics, gaps):
    telemetry.log("fine", BEFORE, severity="INFO")
    for letter in "abcdef"[:patterns]:
        telemetry.log(letter)
        telemetry.log(f"{letter} only before", BEFORE)  # not a pattern of the window
    for letter in "abcdefg"[:metrics]:
        telemetry.metric(letter, 1)
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    await investigate(worker, telemetry.place.organization_id, investigation_id, FakeProvider())
    report = report_of(telemetry, investigation_id)
    assert report["dataGaps"] == [*NOT_COLLECTED, *gaps]
    assert len(report["observations"]) == min(patterns, 5) + min(metrics, 5)


@pytest.mark.parametrize("has_telemetry", [True, False])
async def test_labels_the_report_of_the_fake_model(worker, telemetry, has_telemetry):
    if has_telemetry:
        telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    await investigate(worker, telemetry.place.organization_id, investigation_id, FakeProvider())
    report = report_of(telemetry, investigation_id)
    assert (report["testOutput"], report["model"]) == (True, None)


UNKNOWN_CITATION = answer_with(hypothesis(supports=["E1", "E99"]))
UNKNOWN_CONTRADICTION = answer_with(hypothesis(contradicts=[SECRET[:10]]))
NO_SUPPORT = answer_with(hypothesis(supports=[]))
EXTRA_FIELD = answer_with(**{SECRET: 1})
SIX_HYPOTHESES = answer_with(*[hypothesis()] * 6)
CITED_TWICE = answer_with(hypothesis(supports=["E1", " E1"]))
CITED_ON_BOTH_SIDES = answer_with(hypothesis(contradicts=["E1"]))


@pytest.mark.parametrize(
    "answer",
    [
        "not json",
        "{}",
        UNKNOWN_CITATION,
        UNKNOWN_CONTRADICTION,
        NO_SUPPORT,
        EXTRA_FIELD,
        SIX_HYPOTHESES,
        CITED_TWICE,
        CITED_ON_BOTH_SIDES,
    ],
)
async def test_refuses_an_invalid_answer(worker, telemetry, answer):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    organization_id = telemetry.place.organization_id

    with pytest.raises(InvestigationFailed) as error:
        await investigate(worker, organization_id, investigation_id, StubProvider(answer))
    assert error.value.code == "invalid_model_output"
    assert str(error.value) == "invalid_model_output"

    outcome = await fail_investigation(worker, organization_id, investigation_id, error.value.code)
    assert outcome == ("failed", "invalid_model_output")
    assert telemetry.status(investigation_id) == ("failed", "invalid_model_output", "failed")
    assert_nothing_saved(telemetry, investigation_id)


async def test_fails_with_the_code_of_the_model(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    organization_id = telemetry.place.organization_id

    class UnavailableProvider(FakeProvider):
        async def analyze(self, instructions: str, data: str) -> str:
            raise LlmFailed("llm_unavailable")

    with pytest.raises(InvestigationFailed) as error:
        await investigate(worker, organization_id, investigation_id, UnavailableProvider())
    assert error.value.code == "llm_unavailable"
    await fail_investigation(worker, organization_id, investigation_id, error.value.code)
    assert telemetry.status(investigation_id) == ("failed", "llm_unavailable", "failed")
    assert_nothing_saved(telemetry, investigation_id)


async def test_holds_no_transaction_while_the_model_works(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    seen: list[object] = []

    class LookingProvider(FakeProvider):
        async def analyze(self, instructions: str, data: str) -> str:
            seen.append(worker.info.transaction_status)
            seen.append(telemetry.status(investigation_id)[0])
            return await super().analyze(instructions, data)

    await investigate(worker, telemetry.place.organization_id, investigation_id, LookingProvider())
    assert seen == [TransactionStatus.IDLE, "running"]


@pytest.mark.parametrize("status", ["running", "completed", "failed", "cancelled"])
async def test_starts_only_a_queued_investigation(worker, telemetry, status):
    investigation_id = telemetry.start_investigation()
    telemetry.set_status(investigation_id, status)
    provider = StubProvider(answer_with())
    with pytest.raises(RuntimeError, match="not queued"):
        await investigate(worker, telemetry.place.organization_id, investigation_id, provider)
    assert telemetry.status(investigation_id)[0] == status


async def test_saves_nothing_when_the_job_is_not_running(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()  # never claimed
    with pytest.raises(RuntimeError, match="job is not running"):
        await investigate(worker, telemetry.place.organization_id, investigation_id, FakeProvider())
    assert telemetry.status(investigation_id) == ("running", None, "queued")
    assert_nothing_saved(telemetry, investigation_id)


async def test_cannot_investigate_for_another_organization(worker, telemetry, orgs):
    investigation_id = telemetry.start_investigation()
    with pytest.raises(RuntimeError, match="not queued"):
        await investigate(worker, orgs.b, investigation_id, FakeProvider())
    with pytest.raises(RuntimeError, match="No such investigation"):
        await fail_investigation(worker, orgs.b, investigation_id, "internal_error")
    assert telemetry.status(investigation_id) == ("queued", None, "queued")


async def test_saves_nothing_when_cancelled_while_the_model_works(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)

    class SlowProvider(FakeProvider):
        async def analyze(self, instructions: str, data: str) -> str:
            telemetry.set_status(investigation_id, "cancelled")
            return await super().analyze(instructions, data)

    organization_id = telemetry.place.organization_id
    with pytest.raises(RuntimeError, match="no longer running"):
        await investigate(worker, organization_id, investigation_id, SlowProvider())
    assert_nothing_saved(telemetry, investigation_id)
    outcome = await fail_investigation(worker, organization_id, investigation_id, "internal_error")
    assert outcome == ("cancelled", None)
    assert telemetry.status(investigation_id) == ("cancelled", None, "failed")


async def test_a_failure_never_replaces_a_saved_result(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    organization_id = telemetry.place.organization_id
    await investigate(worker, organization_id, investigation_id, FakeProvider())
    outcome = await fail_investigation(worker, organization_id, investigation_id, "internal_error")
    assert outcome == ("completed", None)
    assert telemetry.status(investigation_id) == ("completed", None, "succeeded")


async def test_records_the_end_of_an_investigation_once(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    organization_id = telemetry.place.organization_id
    await investigate(worker, organization_id, investigation_id, FakeProvider())
    assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]
    # Too late to change the result, so there is nothing to record.
    await fail_investigation(worker, organization_id, investigation_id, "internal_error")
    assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]


async def test_records_a_failure_once(worker, telemetry):
    investigation_id = telemetry.start_investigation()
    await claim(worker)
    organization_id = telemetry.place.organization_id
    for _ in range(2):
        await fail_investigation(worker, organization_id, investigation_id, "timeout")
        assert audit_entries(telemetry, investigation_id) == [
            finished(status="failed", errorCode="timeout")
        ]


async def test_records_nothing_when_the_result_is_not_saved(worker, telemetry):
    investigation_id = telemetry.start_investigation()  # never claimed
    with pytest.raises(RuntimeError, match="job is not running"):
        await investigate(worker, telemetry.place.organization_id, investigation_id, FakeProvider())
    assert audit_entries(telemetry, investigation_id) == []
