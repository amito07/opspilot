from dataclasses import replace
from datetime import datetime, timedelta
from uuid import UUID, uuid4

import psycopg
import pytest
from conftest import BEFORE, START, WORKER_URL, ScriptedProvider, answer_with, hypothesis
from psycopg.pq import TransactionStatus

from app.investigation import InvestigationFailed, fail_investigation, investigate
from app.job import Job, LeaseLost, claim_job, renew_lease
from app.llm import FakeProvider, LlmFailed, Reply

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


async def claim(worker: psycopg.AsyncConnection) -> Job:
    job = await claim_job(worker)
    assert job
    return job


def report_of(telemetry, investigation_id: UUID) -> dict[str, object]:
    [(version, content)] = telemetry.saved(
        "investigation_reports", "schema_version, content", investigation_id
    )
    assert version == 2
    return content


def assert_nothing_saved(telemetry, investigation_id: UUID) -> None:
    for table in RESULT_TABLES:
        assert telemetry.saved(table, "id", investigation_id) == []


async def test_saves_evidence_hypotheses_links_and_report(worker, telemetry):
    log_id = telemetry.log("pool empty after 31 ms")
    telemetry.log("pool empty after 5 ms", BEFORE)
    metric_id = telemetry.metric("latency", 40)
    telemetry.metric("latency", 10, BEFORE)
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    provider = ScriptedProvider(
        answer_with(
            hypothesis(supports=["E2"], contradicts=["E1"]),
            hypothesis(statement="A slow query", strength="weak", supports=["E1", "E2"]),
        )
    )

    status = await investigate(worker, job, provider)

    assert status == "completed"
    assert telemetry.status(investigation_id) == ("completed", None, "succeeded")
    assert provider.calls[0][2]["title"] == "Checkout is slow"
    evidence = telemetry.saved(
        "investigation_evidence",
        "label, source, summary, excerpt, record_count, source_ids, query->'window'",
        investigation_id,
    )
    log_summary = (
        'ERROR 1 x "pool empty after # ms", 1 before, first at 10:05, about the same as before'
    )
    metric_summary = (
        "latency (gauge): average 40 ms, maximum 40 ms, average before 10 ms, "
        "outside its earlier range from 10:05"
    )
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
        (1, "E1", "contradicts"),
        (1, "E2", "supports"),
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
        "timeline": [{"at": "2026-12-29T10:05:00Z", "evidence": "E2", "text": metric_summary}],
    }
    [(times_are_set,)] = telemetry.admin.execute(
        "select v.started_at <= v.finished_at and j.started_at <= j.finished_at "
        "from investigations v join jobs j on j.investigation_id = v.id where v.id = %s",
        [investigation_id],
    ).fetchall()
    assert times_are_set


async def test_is_inconclusive_without_telemetry(worker, telemetry):
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    provider = ScriptedProvider("never asked")

    status = await investigate(worker, job, provider)

    assert status == "inconclusive"
    assert provider.calls == []
    assert telemetry.status(investigation_id) == ("inconclusive", None, "succeeded")
    assert telemetry.saved("investigation_evidence", "id", investigation_id) == []
    assert telemetry.saved("investigation_hypotheses", "id", investigation_id) == []
    assert report_of(telemetry, investigation_id) == {
        "testOutput": False,
        "model": None,  # it was never asked
        "summary": "No warnings, errors, metrics or deployments were found in the window.",
        "window": WINDOW,
        "observations": [],
        "nextSteps": [
            "Check that the window covers the incident",
            "Check that the service sends telemetry",
        ],
        "dataGaps": [*NOT_COLLECTED, NOTHING_BEFORE],
        "timeline": [],
    }


async def test_is_inconclusive_when_the_model_has_no_hypothesis(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)

    status = await investigate(worker, job, ScriptedProvider(answer_with()))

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
    job = await claim(worker)
    await investigate(worker, job, FakeProvider())
    expected = [*NOT_COLLECTED, NOTHING_BEFORE] if is_gap else NOT_COLLECTED
    assert report_of(telemetry, investigation_id)["dataGaps"] == expected


async def test_a_follow_up_knows_the_earlier_result(worker, telemetry):
    telemetry.log("pool empty")
    parent_id = telemetry.start_investigation()
    answer = answer_with(
        hypothesis(statement="First"), hypothesis(statement="Second", strength="weak")
    )
    await investigate(worker, await claim(worker), ScriptedProvider(answer))
    [(first,), _] = telemetry.saved("investigation_hypotheses", "id", parent_id)
    for decision in ("accepted", "rejected"):  # the newest counts
        telemetry.review(first, decision)
    follow_up_id = telemetry.follow_up(parent_id, "Look at the cache")
    provider = ScriptedProvider(answer)
    job = await claim(worker)
    assert job.investigation_id == follow_up_id
    assert await investigate(worker, job, provider) == "completed"
    assert provider.calls[0][2]["follow_up"] == {
        "note": "Look at the cache",
        "earlier_explanations": [
            {"statement": "First", "strength": "moderate", "person": "rejected"},
            {"statement": "Second", "strength": "weak", "person": "undecided"},
        ],
    }
    assert "private" not in str(provider.calls)
    for table in ("investigation_reports", "investigation_steps"):
        assert "cache" not in str(telemetry.saved(table, f"{table}::text", follow_up_id))


async def test_the_timeline_has_what_changed_in_the_order_of_time(worker, telemetry):
    def at(minute: int) -> datetime:
        return START + timedelta(minutes=minute)

    telemetry.log("fine", BEFORE, severity="INFO")
    for minute in (20, 12):
        telemetry.log("pool empty", at(minute))
    telemetry.log("seldom", at(3), severity="WARN")  # no change
    telemetry.metric("latency", 10, BEFORE)
    telemetry.metric("latency", 90, at(8))
    telemetry.deployment("v2", at(-5))
    investigation_id = telemetry.start_investigation()
    await investigate(worker, await claim(worker), FakeProvider())
    report = report_of(telemetry, investigation_id)
    entries = [(entry["at"], entry["text"].split()[0]) for entry in report["timeline"]]
    assert entries == [
        ("2026-12-29T09:55:00Z", "deployment"),
        ("2026-12-29T10:08:00Z", "latency"),
        ("2026-12-29T10:12:00Z", "ERROR"),
    ]
    texts = {item["evidence"]: item["text"] for item in report["observations"]}
    assert all(texts[entry["evidence"]] == entry["text"] for entry in report["timeline"])


async def test_names_evidence_that_was_cut_as_a_gap(worker, telemetry):
    telemetry.log("fine", BEFORE, severity="INFO")
    for letter in "abcdefghi":
        telemetry.log(letter)
    telemetry.log("only before", BEFORE)  # not a pattern of the window
    for letter in "abcdefghij":
        telemetry.metric(letter, 1)
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    await investigate(worker, job, FakeProvider())
    report = report_of(telemetry, investigation_id)
    service = telemetry.scope.service
    assert report["dataGaps"] == [
        *NOT_COLLECTED,
        f"Only 8 of 9 log patterns of {service} are included, those that changed most first",
        f"Only 8 of 10 metrics of {service} are included, those that changed most first",
    ]
    assert len(report["observations"]) == 16


@pytest.mark.parametrize("has_telemetry", [True, False])
async def test_labels_the_report_of_the_fake_model(worker, telemetry, has_telemetry):
    if has_telemetry:
        telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    await investigate(worker, job, FakeProvider())
    report = report_of(telemetry, investigation_id)
    assert (report["testOutput"], report["model"]) == (True, None)


@pytest.mark.parametrize(
    "answer",
    [
        "not json",
        "{}",
        answer_with(hypothesis(supports=[])),
        answer_with(**{SECRET: 1}),
        answer_with(*[hypothesis()] * 6),
    ],
)
async def test_refuses_an_invalid_answer(worker, telemetry, answer):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)

    with pytest.raises(InvestigationFailed) as error:
        await investigate(worker, job, ScriptedProvider(answer))
    assert error.value.code == "invalid_model_output"
    assert str(error.value) == "invalid_model_output"

    outcome = await fail_investigation(worker, job, error.value.code)
    assert outcome == ("failed", "invalid_model_output")
    assert telemetry.status(investigation_id) == ("failed", "invalid_model_output", "failed")
    assert_nothing_saved(telemetry, investigation_id)


async def test_fails_with_the_code_of_the_model(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)

    class UnavailableProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            raise LlmFailed("llm_unavailable")

    with pytest.raises(InvestigationFailed) as error:
        await investigate(worker, job, UnavailableProvider())
    assert error.value.code == "llm_unavailable"
    await fail_investigation(worker, job, error.value.code)
    assert telemetry.status(investigation_id) == ("failed", "llm_unavailable", "failed")
    assert_nothing_saved(telemetry, investigation_id)


async def test_holds_no_transaction_while_the_model_works(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    seen: list[object] = []

    class LookingProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            seen.append(worker.info.transaction_status)
            seen.append(telemetry.status(investigation_id)[0])
            return await super().analyze(instructions, data, schema)

    await investigate(worker, job, LookingProvider())
    assert seen == [TransactionStatus.IDLE, "running"]


class ProcessGone(BaseException):
    """Nothing catches it, so nothing is saved after it. A KeyboardInterrupt would end pytest."""


async def test_goes_on_with_an_investigation_whose_worker_was_lost(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    lost = await claim(worker)

    class EndlessProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            raise ProcessGone

    with pytest.raises(ProcessGone):
        await investigate(worker, lost, EndlessProvider())
    [(started_at,)] = telemetry.saved_investigation("started_at", investigation_id)
    telemetry.expire_lease(investigation_id)
    job = await claim(worker)
    assert (job.investigation_id, job.attempt) == (investigation_id, 2)
    assert await investigate(worker, job, FakeProvider()) == "completed"
    assert telemetry.status(investigation_id) == ("completed", None, "succeeded")
    # When the first attempt started.
    assert telemetry.saved_investigation("started_at", investigation_id) == [(started_at,)]
    assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]


@pytest.mark.parametrize("has_finished", [False, True])
async def test_a_worker_that_lost_its_job_changes_nothing(worker, telemetry, has_finished):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    lost = await claim(worker)

    class SlowProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            telemetry.expire_lease(investigation_id)
            async with await psycopg.AsyncConnection.connect(WORKER_URL, autocommit=True) as other:
                job = await claim(other)
                if has_finished:
                    await investigate(other, job, FakeProvider())
            return Reply(answer_with(hypothesis(statement="From the lost worker")), 0, 0)

    with pytest.raises(LeaseLost):
        await investigate(worker, lost, SlowProvider())
    if has_finished:
        # What it asks for is over, so it learns how it ended.
        assert await fail_investigation(worker, lost, "internal_error") == ("completed", None)
        assert telemetry.status(investigation_id) == ("completed", None, "succeeded")
        assert len(telemetry.saved("investigation_reports", "id", investigation_id)) == 1
        assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]
    else:
        with pytest.raises(LeaseLost):
            await fail_investigation(worker, lost, "internal_error")
        assert telemetry.status(investigation_id) == ("running", None, "running")
        assert_nothing_saved(telemetry, investigation_id)
        assert audit_entries(telemetry, investigation_id) == []
    statements = telemetry.saved("investigation_hypotheses", "statement", investigation_id)
    assert ("From the lost worker",) not in statements


@pytest.mark.parametrize("wrong", ["lease_token", "organization_id"])
async def test_starts_nothing_without_the_right_lease(worker, telemetry, orgs, wrong):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = replace(await claim(worker), **{wrong: orgs.b if wrong == "organization_id" else uuid4()})
    with pytest.raises(LeaseLost):
        await investigate(worker, job, FakeProvider())
    with pytest.raises(LeaseLost):
        await fail_investigation(worker, job, "internal_error")
    assert not await renew_lease(worker, job)
    assert telemetry.status(investigation_id) == ("queued", None, "running")


async def test_renews_a_lease(worker, telemetry):
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    telemetry.expire_lease(investigation_id)
    assert await renew_lease(worker, job)
    assert await claim_job(worker) is None


async def test_saves_nothing_when_cancelled_while_the_model_works(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)

    class SlowProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            telemetry.cancel(investigation_id)
            return await super().analyze(instructions, data, schema)

    with pytest.raises(LeaseLost):
        await investigate(worker, job, SlowProvider())
    assert_nothing_saved(telemetry, investigation_id)
    assert await fail_investigation(worker, job, "internal_error") == ("cancelled", None)
    assert telemetry.status(investigation_id) == ("cancelled", None, "cancelled")


async def test_a_failure_never_replaces_a_saved_result(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    await investigate(worker, job, FakeProvider())
    outcome = await fail_investigation(worker, job, "internal_error")
    assert outcome == ("completed", None)
    assert telemetry.status(investigation_id) == ("completed", None, "succeeded")


async def test_records_the_end_of_an_investigation_once(worker, telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    await investigate(worker, job, FakeProvider())
    assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]
    # Too late to change the result, so there is nothing to record.
    await fail_investigation(worker, job, "internal_error")
    assert audit_entries(telemetry, investigation_id) == [finished(status="completed")]


async def test_records_a_failure_once(worker, telemetry):
    investigation_id = telemetry.start_investigation()
    job = await claim(worker)
    for _ in range(2):
        await fail_investigation(worker, job, "timeout")
        assert audit_entries(telemetry, investigation_id) == [
            finished(status="failed", errorCode="timeout")
        ]
