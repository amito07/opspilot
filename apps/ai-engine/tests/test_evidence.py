import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import psycopg
import pytest
from conftest import ADMIN_URL, BEFORE, DURING, END, LENGTH, START

from app.evidence import (
    Evidence,
    Found,
    Scope,
    find_silence,
    get_deployment_history,
    get_metric_timeseries,
    list_metrics,
    read_baseline,
    search_logs,
)
from app.tenant import tenant_transaction

pytestmark = pytest.mark.anyio

TICK = timedelta(microseconds=1)


async def read(worker: psycopg.AsyncConnection, scope: Scope, query, *args) -> Found:
    """What a function finds that compares with the baseline."""
    async with tenant_transaction(worker, scope.organization_id):
        return await query(worker, scope, await read_baseline(worker, scope), *args)


async def find(worker: psycopg.AsyncConnection, scope: Scope, query, *args) -> list[Evidence]:
    async with tenant_transaction(worker, scope.organization_id):
        return (await query(worker, scope, *args)).items


async def logs(worker, scope: Scope, contains: str | None = None) -> list[Evidence]:
    return (await read(worker, scope, search_logs, contains)).items


async def metrics(worker, scope: Scope) -> list[Evidence]:
    return (await read(worker, scope, list_metrics)).items


async def collect(worker: psycopg.AsyncConnection, scope: Scope) -> list[Evidence]:
    return [*await logs(worker, scope), *await metrics(worker, scope)]


async def test_groups_log_messages_that_differ_only_in_numbers(worker, telemetry):
    later = telemetry.log("timeout after 7 ms", DURING + timedelta(minutes=2))
    first = telemetry.log("timeout after 31 ms", DURING)
    middle = telemetry.log("timeout after 4500 ms", DURING + timedelta(minutes=1))
    [item] = await collect(worker, telemetry.scope)
    assert item == Evidence(
        source="logs",
        service=telemetry.scope.service,
        summary='ERROR 3 x "timeout after # ms", 0 before, first at 10:05',
        excerpt="timeout after 31 ms",
        query={
            "source": "logs",
            "service": telemetry.scope.service,
            "pattern": "timeout after # ms",
            "severities": ["ERROR"],
            "window": {"from": "2026-12-29T10:00:00Z", "to": "2026-12-29T10:30:00Z"},
            "baseline": {"from": "2026-12-29T09:30:00Z", "to": "2026-12-29T10:00:00Z"},
        },
        record_count=3,
        source_ids=[first, middle, later],
        changed=None,
        first_at=DURING,
        key=f"logs:{telemetry.scope.service_id}:ERROR:timeout after # ms",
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
    assert (
        item.summary
        == 'ERROR 4 x "pool empty #", 4 before, first at 10:05, about the same as before'
    )
    assert item.record_count == 4


async def test_reads_only_warnings_and_worse(worker, telemetry):
    for severity in ("TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"):
        telemetry.log(f"a {severity} message", severity=severity)
    items = await collect(worker, telemetry.scope)
    assert [item.excerpt for item in items] == [
        "a FATAL message",
        "a ERROR message",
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
    assert log.summary == 'ERROR 1 x "shared", 0 before, first at 10:05'
    assert metric.summary == "shared (gauge): average 1 ms, maximum 1 ms, no earlier values"


async def test_returns_at_most_eight_items_and_counts_all(worker, telemetry):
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
    for name in "jihgfedcba":
        telemetry.metric(name, 1)
    patterns = await read(worker, telemetry.scope, search_logs)
    found = await read(worker, telemetry.scope, list_metrics)
    assert (patterns.total, found.total) == (3001, 10)
    # The most frequent first, then by pattern.
    names = ["zebra", "b", "ba", "baa", "baaa", "baab", "baac", "baad"]
    assert [item.query["pattern"] for item in patterns.items] == names
    assert [item.query["name"] for item in found.items] == list("abcdefgh")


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
        "rose (gauge): average 2250 ms, maximum 4100 ms, average before 180 ms,"
        " outside its earlier range from 10:05",
        "fell (gauge): average 40 ms, maximum 40 ms, average before 100 ms,"
        " outside its earlier range from 10:05",
        "steady (gauge): average 10.5 ms, maximum 11 ms, average before 10 ms,"
        " about the same as before",
    ]
    assert [item.source for item in items] == ["metrics"] * 3
    assert [item.excerpt for item in items] == [None] * 3
    assert items[0].record_count == 2
    assert items[0].query == {
        "source": "metrics",
        "service": telemetry.scope.service,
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
        "new.count (delta): total 4, no earlier values",
        "errors.count (delta): total 50, total before 2",
        "gauge.up (gauge): average 110 ms, maximum 110 ms, average before 100 ms,"
        " about the same as before",
        "gauge.down (gauge): average 95 ms, maximum 95 ms, average before 100 ms,"
        " about the same as before",
        "same.count (delta): total 3, total before 3, about the same as before",
    ]
    assert items[1].record_count == 50


async def test_measures_the_baseline_in_real_time_across_a_clock_change(worker, telemetry):
    new_york = ZoneInfo("America/New_York")
    # Clocks went from 2:00 to 3:00, so this window is two hours long.
    start = datetime(2026, 3, 8, 1, 30, tzinfo=new_york)
    end = datetime(2026, 3, 8, 4, 30, tzinfo=new_york)
    telemetry.log("late", datetime(2026, 3, 8, 7, 0, tzinfo=UTC))
    telemetry.log("late", datetime(2026, 3, 8, 4, 30, tzinfo=UTC))
    telemetry.log("late", datetime(2026, 3, 8, 4, 29, tzinfo=UTC))
    [item] = await collect(worker, replace(telemetry.scope, start=start, end=end))
    assert item.summary == 'ERROR 1 x "late", 1 before, first at 07:00, about the same as before'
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
        "a.new (gauge): average 5 ms, maximum 5 ms, no earlier values",
        "from.zero (gauge): average 3 ms, maximum 3 ms, average before 0 ms,"
        " outside its earlier range from 10:05",
        "doubled (gauge): average 2 ms, maximum 2 ms, average before 1 ms,"
        " outside its earlier range from 10:05",
        "still.zero (gauge): average 0 ms, maximum 0 ms, average before 0 ms,"
        " about the same as before",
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
        "grew (gauge): average 1.798e+308 ms, maximum 1.798e+308 ms, average before 4.941e-324 ms,"
        " outside its earlier range from 10:05",
        "huge (gauge): average 1.798e+308 ms, maximum 1.798e+308 ms, average before -1.798e+308 ms,"
        " outside its earlier range from 10:05",
        "tiny (gauge): average 1.647e-324 ms, maximum 4.941e-324 ms, average before 1.798e+308 ms,"
        " outside its earlier range from 10:05",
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
    assert item.summary == 'ERROR 1 x "#xxxxx…", 0 before, first at 10:05'


async def test_groups_messages_whose_digits_run_past_the_pattern_length(worker, telemetry):
    for digits in ("1", "2" * 30, "3" * 900):
        telemetry.log("y" * 190 + digits + " end")
    [item] = await collect(worker, telemetry.scope)
    assert item.summary == f'ERROR 3 x "{"y" * 190}# end", 0 before, first at 10:05'


async def test_marks_a_pattern_that_was_cut(worker, telemetry):
    telemetry.log("a" * 200)
    telemetry.log("b" * 201)
    telemetry.log("7" * 2001)  # only the start of a very long message is read
    assert [item.summary for item in await collect(worker, telemetry.scope)] == [
        'ERROR 1 x "#…", 0 before, first at 10:05',
        f'ERROR 1 x "{"a" * 200}", 0 before, first at 10:05',
        f'ERROR 1 x "{"b" * 200}…", 0 before, first at 10:05',
    ]


async def test_treats_quotes_and_placeholders_in_messages_as_text(worker, telemetry):
    message = """'; drop table jobs; -- %s "quoted" \\1"""
    telemetry.log(message)
    [item] = await collect(worker, telemetry.scope)
    assert item.excerpt == message


async def test_waits_for_the_removal_of_old_days_without_blocking_it(worker, telemetry):
    """The removal locks metrics before logs. A reader that holds the logs by then deadlocks."""
    pid = worker.info.backend_pid

    async def read_telemetry() -> None:
        async with tenant_transaction(worker, telemetry.scope.organization_id):
            await read_baseline(worker, telemetry.scope)

    with psycopg.connect(ADMIN_URL) as removal:
        removal.execute("lock table metric_samples in access exclusive mode")
        reading = asyncio.create_task(read_telemetry())
        waiting = "select exists (select from pg_locks where pid = %s and not granted)"
        async with asyncio.timeout(5):
            while not removal.execute(waiting, [pid]).fetchone()[0]:
                await asyncio.sleep(0.02)
        # Not by locking the logs here, which the tests in another process may be using.
        holding = (
            "select count(*) from pg_locks where pid = %s and granted "
            "and relation = 'application_logs'::regclass"
        )
        held = removal.execute(holding, [pid]).fetchone()[0]
        removal.rollback()
        await reading
    assert held == 0


async def test_lists_what_changed_first_and_then_the_most_severe(worker, telemetry):
    for at in (BEFORE, DURING):
        for _ in range(9):
            telemetry.log("always there", at)
    for _ in range(20):
        telemetry.log("a new warning", severity="WARN")
    for _ in range(4):
        telemetry.log("a new error")
    telemetry.log("stopped", severity="FATAL")
    telemetry.log("seldom", severity="WARN")
    items = await logs(worker, telemetry.scope)
    assert [(item.excerpt, item.changed) for item in items] == [
        ("stopped", True),
        ("a new error", True),
        ("a new warning", True),
        ("always there", False),
        ("seldom", False),
    ]


@pytest.mark.parametrize(
    ("severity", "before", "during", "changed"),
    [
        ("ERROR", 0, 1, True),
        ("WARN", 0, 2, False),
        ("WARN", 0, 3, True),
        ("ERROR", 1, 3, False),  # a difference of only 2
        ("ERROR", 1, 4, True),
        ("ERROR", 4, 7, False),
        ("ERROR", 4, 8, True),
        ("ERROR", 8, 5, False),
        ("ERROR", 8, 4, True),
        ("ERROR", 3, 1, False),
    ],
)
async def test_when_a_log_pattern_has_changed(worker, telemetry, severity, before, during, changed):
    telemetry.log("fine", BEFORE, severity="INFO")
    for _ in range(before):
        telemetry.log("x", BEFORE, severity=severity)
    for _ in range(during):
        telemetry.log("x", severity=severity)
    [item] = await logs(worker, telemetry.scope)
    assert item.changed is changed


@pytest.mark.parametrize(
    ("kind", "before", "during", "changed"),
    [
        ("gauge", [100], [119], False),
        ("gauge", [100], [120], True),
        ("gauge", [100], [81], False),
        ("gauge", [100], [80], True),
        ("gauge", [10] * 10, [10] * 99 + [19], False),
        ("gauge", [10] * 10, [10] * 99 + [20], True),  # one sample twice as high as ever
        ("delta", [1] * 10, [1] * 9 + [2], False),
        ("gauge", [0], [0], False),
        ("gauge", [0], [0.1], True),
        ("gauge", [-10], [-5], True),
        ("gauge", [], [0], False),
        ("gauge", [], [1], True),
    ],
)
async def test_when_a_metric_has_changed(worker, telemetry, kind, before, during, changed):
    telemetry.metric("another", 1, BEFORE)
    for value in before:
        telemetry.metric("x", value, BEFORE, kind=kind)
    for value in during:
        telemetry.metric("x", value, kind=kind)
    [item] = await metrics(worker, telemetry.scope)
    assert item.changed is changed


async def test_cannot_say_what_changed_when_there_was_nothing_before(worker, telemetry):
    for place in telemetry.elsewhere:
        telemetry.log("x", BEFORE, place=place)
        telemetry.metric("x", 1, BEFORE, place=place)
    for _ in range(5):
        telemetry.log("x")
    telemetry.metric("x", 1)
    assert [item.changed for item in await collect(worker, telemetry.scope)] == [None, None]
    # A log shows that the service was there, but not that it measured anything.
    telemetry.log("fine", BEFORE, severity="INFO")
    assert [item.changed for item in await collect(worker, telemetry.scope)] == [True, None]


async def test_says_when_something_started(worker, telemetry):
    telemetry.log("fine", BEFORE)
    for minute in (20, 12, 25):
        telemetry.log("x", START + timedelta(minutes=minute))
    for minute, value in [(-5, 10), (-4, 12), (1, 11), (8, 30), (9, 35), (10, 40)]:
        telemetry.metric("latency", value, START + timedelta(minutes=minute))
    log, metric = await collect(worker, telemetry.scope)
    assert log.first_at == START + timedelta(minutes=12)
    assert metric.first_at == START + timedelta(minutes=8)
    assert metric.summary.endswith("outside its earlier range from 10:08")


async def test_knows_whether_something_began_or_was_there_before(worker, telemetry):
    telemetry.log("old", BEFORE)
    for _ in range(9):
        telemetry.log("old")
    telemetry.log("new")
    items = await logs(worker, telemetry.scope)
    assert {item.excerpt: item.is_start for item in items} == {"old": False, "new": True}


@pytest.mark.parametrize("sign", [1, -1])
@pytest.mark.parametrize("stray", [7, 9, 13, 25])
async def test_a_stray_value_is_not_the_start_of_a_change(worker, telemetry, sign, stray):
    for minute in range(-10, 30):
        value = (8 if minute % 2 else 12) if minute < 15 else 50
        if minute == 3:
            value = stray
        telemetry.metric("latency", sign * value, START + timedelta(minutes=minute))
    [item] = await metrics(worker, telemetry.scope)
    assert (item.changed, item.is_start) == (True, True)
    assert item.first_at == START + timedelta(minutes=15)


async def test_a_slow_rise_starts_when_it_leaves_the_earlier_range(worker, telemetry):
    for minute in range(-10, 30):
        telemetry.metric("disk", 50 + max(minute, 0), START + timedelta(minutes=minute))
    [item] = await metrics(worker, telemetry.scope)
    assert START < item.first_at <= START + timedelta(minutes=4)


async def test_an_unchanged_metric_over_time_says_so(worker, telemetry):
    telemetry.metric("latency", 10, BEFORE)
    telemetry.metric("latency", 10)
    [item] = (await read(worker, telemetry.scope, get_metric_timeseries, "latency")).items
    assert item.summary.endswith("The window starts at 10:00, about the same as before")


async def test_keeps_severities_apart(worker, telemetry):
    telemetry.log("x")
    telemetry.log("x", severity="WARN")
    items = await logs(worker, telemetry.scope)
    assert [item.query["severities"] for item in items] == [["ERROR"], ["WARN"]]


async def test_a_message_cannot_imitate_the_counts(worker, telemetry):
    telemetry.log('a", 900 before, first at 10:00\nERROR 5 x "b')
    [item] = await logs(worker, telemetry.scope)
    text = json.dumps('a", # before, first at #:#\nERROR # x "b')
    assert item.summary == f"ERROR 1 x {text}, 0 before, first at 10:05"


async def test_searches_all_severities_for_a_text(worker, telemetry):
    telemetry.log("Stock level read for 17 items", severity="INFO")
    telemetry.log("stock LEVEL read for 5 items", severity="DEBUG")
    telemetry.log("something else")
    items = await logs(worker, telemetry.scope, "Level read for 9 it")
    assert [item.query["severities"] for item in items] == [["INFO"], ["DEBUG"]]
    assert items[0].query["contains"] == "Level read for 9 it"
    assert await logs(worker, telemetry.scope, "no such text") == []


@pytest.mark.parametrize("text", ["%", "_", "'", "\\", "100%", "a_b", "\\%", '"', "%s", "%(name)s"])
async def test_searches_for_special_characters_as_they_are(worker, telemetry, text):
    telemetry.log(f"with {text} inside")
    telemetry.log("with nothing inside, a-b 100")
    items = await logs(worker, telemetry.scope, text)
    assert [item.excerpt for item in items] == [f"with {text} inside"]


async def test_keeps_calls_to_different_servers_apart(worker, telemetry):
    for server, value in [("fraud", 2000), ("bank", 50), (None, 7)]:
        telemetry.metric("client.duration", 50, BEFORE, server=server)
        telemetry.metric("client.duration", value, server=server)
    items = await metrics(worker, telemetry.scope)
    assert [item.summary.split(" (")[0] for item in items] == [
        'client.duration to "fraud"',
        "client.duration",
        'client.duration to "bank"',
    ]
    assert [item.query.get("server") for item in items] == ["fraud", None, "bank"]


async def test_shows_a_metric_over_time(worker, telemetry):
    for minute, value in [(-30, 10), (-28, 20), (-1, 30), (0, 40), (29, 50)]:
        telemetry.metric("latency", value, START + timedelta(minutes=minute))
    telemetry.metric("latency", 99, kind="delta", unit=None)
    telemetry.metric("other", 1)
    items = (await read(worker, telemetry.scope, get_metric_timeseries, "latency")).items
    gauge = next(item for item in items if "(gauge)" in item.summary)
    assert gauge.summary == (
        "latency (gauge): averages in ms every 5 minutes from 09:30: "
        "15, -, -, -, -, 30, 40, -, -, -, -, 50. The window starts at 10:00"
    )
    assert len(items) == 2
    listed = {item.key for item in await metrics(worker, telemetry.scope)}
    assert not listed & {item.key for item in items}
    assert await read(worker, telemetry.scope, get_metric_timeseries, "none") == Found([], 0)


async def test_lists_deployments_in_and_shortly_before_the_window(worker, telemetry):
    hour = timedelta(hours=1)
    telemetry.deployment("too old", START - hour - TICK)
    telemetry.deployment("too new", END)
    first = telemetry.deployment("v1", START - hour)
    telemetry.deployment("v2", DURING, 'Fix "quotes"', status="failed")
    for place in telemetry.elsewhere:
        telemetry.deployment("elsewhere", place=place)
    items = await find(worker, telemetry.scope, get_deployment_history)
    assert [item.summary for item in items] == [
        'deployment of version "v2" (failed) at 10:05, 5 minutes after the window started: '
        '"Fix \\"quotes\\""',
        'deployment of version "v1" (succeeded) at 09:00, 60 minutes before the window started',
    ]
    assert (items[1].source_ids, items[1].changed, items[1].source) == (
        [first],
        True,
        "deployments",
    )
    assert items[1].query["period"] == {
        "from": "2026-12-29T09:00:00Z",
        "to": "2026-12-29T10:30:00Z",
    }


@pytest.mark.parametrize("table", ["application_logs", "metric_samples"])
@pytest.mark.parametrize(
    ("before", "last", "is_silent"),
    [(10, 22, True), (9, 22, False), (10, 23, False), (10, None, True)],
)
async def test_notices_a_service_that_went_silent(
    worker, telemetry, table, before, last, is_silent
):
    def send(at: datetime) -> None:
        if table == "application_logs":
            telemetry.log("fine", at, severity="INFO")
        else:
            telemetry.metric("x", 1, at)

    for _ in range(before):
        send(BEFORE)
    if last is not None:
        send(START + timedelta(minutes=last))
    for place in telemetry.elsewhere:
        telemetry.log("x", END - TICK, place=place)
        telemetry.metric("x", 1, END - TICK, place=place)
    items = await find(worker, telemetry.scope, find_silence, table)
    assert len(items) == is_silent
    if is_silent:
        kind = "logs" if table == "application_logs" else "metrics"
        since = "09:55" if last is None else "10:22"
        text = f"no {kind} since {since}, but {before} in the period before the window"
        assert (items[0].summary, items[0].changed) == (text, True)
        assert items[0].first_at == (START if last is None else START + timedelta(minutes=last))
