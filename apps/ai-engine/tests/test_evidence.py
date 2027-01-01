import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import psycopg
import pytest
from conftest import ADMIN_URL, BEFORE, DURING, END, LENGTH, START

from app.evidence import Evidence, Scope, collect_evidence, has_baseline
from app.tenant import tenant_transaction

pytestmark = pytest.mark.anyio

TICK = timedelta(microseconds=1)


async def collect(worker: psycopg.AsyncConnection, scope: Scope) -> list[Evidence]:
    async with tenant_transaction(worker, scope.organization_id):
        return (await collect_evidence(worker, scope)).items


async def test_groups_log_messages_that_differ_only_in_numbers(worker, telemetry):
    later = telemetry.log("timeout after 7 ms", DURING + timedelta(minutes=2))
    first = telemetry.log("timeout after 31 ms", DURING)
    middle = telemetry.log("timeout after 4500 ms", DURING + timedelta(minutes=1))
    [item] = await collect(worker, telemetry.scope)
    assert item == Evidence(
        label="E1",
        source="logs",
        summary='3 x "timeout after # ms", 0 before',
        excerpt="timeout after 31 ms",
        query={
            "source": "logs",
            "pattern": "timeout after # ms",
            "severities": ["WARN", "ERROR", "FATAL"],
            "window": {"from": "2026-12-29T10:00:00Z", "to": "2026-12-29T10:30:00Z"},
            "baseline": {"from": "2026-12-29T09:30:00Z", "to": "2026-12-29T10:00:00Z"},
        },
        record_count=3,
        source_ids=[first, middle, later],
    )
    assert json.loads(json.dumps(item.query)) == item.query


async def test_names_only_the_first_five_records(worker, telemetry):
    ids = [telemetry.log(f"attempt {number}") for number in range(7)]
    [item] = await collect(worker, telemetry.scope)
    assert item.record_count == 7
    assert item.source_ids == sorted(ids)[:5]  # all at the same time, so the ID decides


async def test_compares_the_window_with_the_period_before_it(worker, telemetry):
    for number in range(4):
        telemetry.log(f"pool empty {number}")
    for number in range(3):
        telemetry.log(f"pool empty {number}", BEFORE)
    telemetry.log("pool empty 1", START - LENGTH)
    telemetry.log("pool empty 1", START - LENGTH - TICK)
    telemetry.log("only before", BEFORE)
    telemetry.metric("only.before", 1, BEFORE)
    [item] = await collect(worker, telemetry.scope)
    assert item.summary == '4 x "pool empty #", 4 before'
    assert item.record_count == 4


async def test_reads_only_warnings_and_worse(worker, telemetry):
    for severity in ("TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"):
        telemetry.log(f"a {severity} message", severity=severity)
    items = await collect(worker, telemetry.scope)
    assert [item.excerpt for item in items] == [
        "a ERROR message",
        "a FATAL message",
        "a WARN message",
    ]


async def test_includes_the_start_and_excludes_the_end_of_the_window(worker, telemetry):
    for at in (START, END - TICK, END):
        telemetry.log("edge", at)
        telemetry.metric("edge", 1, at)
    assert [item.record_count for item in await collect(worker, telemetry.scope)] == [2, 2]


async def test_ignores_other_services_environments_and_organizations(worker, telemetry):
    for place in telemetry.elsewhere:
        for at in (BEFORE, DURING):
            telemetry.log("shared", at, place=place)
            telemetry.metric("shared", 100, at, place=place)
    assert await collect(worker, telemetry.scope) == []

    telemetry.log("shared")
    telemetry.metric("shared", 1)
    log, metric = await collect(worker, telemetry.scope)
    assert log.summary == '1 x "shared", 0 before'
    assert metric.summary == "shared (gauge): average 1 ms, maximum 1 ms, no earlier values"


async def test_returns_at_most_five_log_items_and_five_metrics(worker, telemetry):
    telemetry.create_day(DURING)
    telemetry.admin.execute(
        "insert into application_logs "
        "(organization_id, service_id, environment_id, timestamp, severity, message) "
        "select %s, %s, %s, %s, 'ERROR', "
        "translate(number::text, '0123456789', 'abcdefghij') from generate_series(1, 3000) number",
        [*telemetry.place, DURING],
    )
    telemetry.log("zebra")
    telemetry.log("zebra")
    for name in "gfedcba":
        telemetry.metric(name, 1)
    async with tenant_transaction(worker, telemetry.scope.organization_id):
        collected = await collect_evidence(worker, telemetry.scope)
    items = collected.items
    assert (collected.pattern_count, collected.metric_count) == (3001, 7)
    assert [item.label for item in items] == [f"E{number}" for number in range(1, 11)]
    # The most frequent first, then by pattern.
    assert [item.query["pattern"] for item in items[:5]] == ["zebra", "b", "ba", "baa", "baaa"]
    assert [item.query["name"] for item in items[5:]] == ["a", "b", "c", "d", "e"]


async def test_reports_the_metric_that_changed_most_first(worker, telemetry):
    for name, before, during in [
        ("steady", [10, 10], [10, 11]),
        ("fell", [100], [40]),
        ("rose", [150, 210], [400, 4100.4]),
    ]:
        for value in before:
            telemetry.metric(name, value, BEFORE)
        for value in during:
            telemetry.metric(name, value)
    items = await collect(worker, telemetry.scope)
    assert [item.summary for item in items] == [
        "rose (gauge): average 2250 ms, maximum 4100 ms, average before 180 ms",
        "fell (gauge): average 40 ms, maximum 40 ms, average before 100 ms",
        "steady (gauge): average 10.5 ms, maximum 11 ms, average before 10 ms",
    ]
    assert [item.source for item in items] == ["metrics"] * 3
    assert [item.excerpt for item in items] == [None] * 3
    assert items[0].record_count == 2
    assert items[0].query == {
        "source": "metrics",
        "name": "rose",
        "type": "gauge",
        "unit": "ms",
        "window": {"from": "2026-12-29T10:00:00Z", "to": "2026-12-29T10:30:00Z"},
        "baseline": {"from": "2026-12-29T09:30:00Z", "to": "2026-12-29T10:00:00Z"},
    }


async def test_compares_a_delta_metric_by_its_total(worker, telemetry):
    for name, before, during in [("gauge.up", 100, 110), ("gauge.down", 100, 95)]:
        telemetry.metric(name, before, BEFORE)
        telemetry.metric(name, during)
    for name, before, during in [
        ("errors.count", 2, 50),
        ("same.count", 3, 3),
        ("new.count", 0, 4),
    ]:
        for _ in range(before):
            telemetry.metric(name, 1, BEFORE, kind="delta", unit=None)
        for _ in range(during):
            telemetry.metric(name, 1, kind="delta", unit=None)
    items = await collect(worker, telemetry.scope)
    assert [item.summary for item in items] == [
        "errors.count (delta): total 50, total before 2",
        "gauge.up (gauge): average 110 ms, maximum 110 ms, average before 100 ms",
        "gauge.down (gauge): average 95 ms, maximum 95 ms, average before 100 ms",
        "same.count (delta): total 3, total before 3",
        "new.count (delta): total 4, no earlier values",
    ]
    assert items[0].record_count == 50


async def test_measures_the_baseline_in_real_time_across_a_clock_change(worker, telemetry):
    new_york = ZoneInfo("America/New_York")
    # Clocks went from 2:00 to 3:00, so this window is two hours long.
    start = datetime(2026, 3, 8, 1, 30, tzinfo=new_york)
    end = datetime(2026, 3, 8, 4, 30, tzinfo=new_york)
    telemetry.log("late", datetime(2026, 3, 8, 7, 0, tzinfo=UTC))
    telemetry.log("late", datetime(2026, 3, 8, 4, 30, tzinfo=UTC))
    telemetry.log("late", datetime(2026, 3, 8, 4, 29, tzinfo=UTC))
    [item] = await collect(worker, replace(telemetry.scope, start=start, end=end))
    assert item.summary == '1 x "late", 1 before'
    assert item.query["window"] == {"from": "2026-03-08T06:30:00Z", "to": "2026-03-08T08:30:00Z"}
    assert item.query["baseline"] == {"from": "2026-03-08T04:30:00Z", "to": "2026-03-08T06:30:00Z"}


async def test_keeps_metrics_of_another_type_or_unit_apart(worker, telemetry):
    telemetry.metric("load", 1, kind="delta", unit=None)
    telemetry.metric("load", 2, kind="gauge", unit=None)
    telemetry.metric("load", 3, kind="gauge", unit="s")
    assert [item.summary for item in await collect(worker, telemetry.scope)] == [
        "load (delta): total 1, no earlier values",
        "load (gauge): average 3 s, maximum 3 s, no earlier values",
        "load (gauge): average 2, maximum 2, no earlier values",
    ]


async def test_handles_a_metric_without_earlier_values_or_with_a_baseline_of_zero(
    worker, telemetry
):
    telemetry.metric("a.new", 5)
    for name, before, during in [("doubled", 1, 2), ("from.zero", 0, 3), ("still.zero", 0, 0)]:
        telemetry.metric(name, before, BEFORE)
        telemetry.metric(name, during)
    assert [item.summary for item in await collect(worker, telemetry.scope)] == [
        "from.zero (gauge): average 3 ms, maximum 3 ms, average before 0 ms",
        "doubled (gauge): average 2 ms, maximum 2 ms, average before 1 ms",
        "still.zero (gauge): average 0 ms, maximum 0 ms, average before 0 ms",
        "a.new (gauge): average 5 ms, maximum 5 ms, no earlier values",
    ]


async def test_handles_extreme_metric_values(worker, telemetry):
    largest = 1.7976931348623157e308
    smallest = 5e-324
    for value in (largest, largest):
        telemetry.metric("huge", value)
        telemetry.metric("huge", -value, BEFORE)
    for value in (smallest, 0, 0):
        telemetry.metric("tiny", value)
        telemetry.metric("tiny", largest, BEFORE)
    telemetry.metric("grew", largest)
    telemetry.metric("grew", smallest, BEFORE)
    for value in (float("nan"), float("inf"), float("-inf")):
        telemetry.metric("not.a.number", value)
        telemetry.metric("huge", value)
    assert [item.summary for item in await collect(worker, telemetry.scope)] == [
        "grew (gauge): average 1.798e+308 ms, maximum 1.798e+308 ms, average before 4.941e-324 ms",
        "huge (gauge): average 1.798e+308 ms, maximum 1.798e+308 ms, average before -1.798e+308 ms",
        "tiny (gauge): average 1.647e-324 ms, maximum 4.941e-324 ms, average before 1.798e+308 ms",
    ]


async def test_returns_nothing_without_telemetry(worker, telemetry):
    assert await collect(worker, telemetry.scope) == []


async def test_shortens_a_long_message(worker, telemetry):
    message = "failed 12345 " + "x" * 1000
    telemetry.log(message)
    [item] = await collect(worker, telemetry.scope)
    assert item.excerpt == message[:300]
    assert item.query["pattern"] == ("failed # " + "x" * 1000)[:200]


async def test_reads_only_the_first_2000_characters_of_a_message(worker, telemetry):
    telemetry.log("7" * 1995 + "x" * 300)
    [item] = await collect(worker, telemetry.scope)
    assert item.summary == '1 x "#xxxxx…", 0 before'


async def test_groups_messages_whose_digits_run_past_the_pattern_length(worker, telemetry):
    for digits in ("1", "2" * 30, "3" * 900):
        telemetry.log("y" * 190 + digits + " end")
    [item] = await collect(worker, telemetry.scope)
    assert item.summary == f'3 x "{"y" * 190}# end", 0 before'


async def test_marks_a_pattern_that_was_cut(worker, telemetry):
    telemetry.log("a" * 200)
    telemetry.log("b" * 201)
    telemetry.log("7" * 2001)  # only the start of a very long message is read
    assert [item.summary for item in await collect(worker, telemetry.scope)] == [
        '1 x "#…", 0 before',
        f'1 x "{"a" * 200}", 0 before',
        f'1 x "{"b" * 200}…", 0 before',
    ]


async def test_treats_quotes_and_placeholders_in_messages_as_text(worker, telemetry):
    message = """'; drop table jobs; -- %s "quoted" \\1"""
    telemetry.log(message)
    [item] = await collect(worker, telemetry.scope)
    assert item.excerpt == message


@pytest.mark.parametrize("read", [collect_evidence, has_baseline])
async def test_waits_for_the_removal_of_old_days_without_blocking_it(worker, telemetry, read):
    """The removal locks metrics before logs. A reader that holds the logs by then deadlocks."""
    pid = worker.info.backend_pid

    async def read_telemetry() -> None:
        async with tenant_transaction(worker, telemetry.scope.organization_id):
            await read(worker, telemetry.scope)

    with psycopg.connect(ADMIN_URL) as removal:
        removal.execute("lock table metric_samples in access exclusive mode")
        reading = asyncio.create_task(read_telemetry())
        waiting = "select exists (select from pg_locks where pid = %s and not granted)"
        async with asyncio.timeout(5):
            while not removal.execute(waiting, [pid]).fetchone()[0]:
                await asyncio.sleep(0.02)
        try:
            removal.execute("lock table application_logs in access exclusive mode nowait")
        finally:
            removal.rollback()
            await reading
