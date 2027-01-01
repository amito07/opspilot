import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.rows import DictRow, dict_row

# Every query reads the window and the baseline, the equally long period just before it. They group
# in the database, so memory use here does not depend on the number of records. `group_count` counts
# all groups, because it is computed before the limit.
#
# `changed` is null when there is nothing to compare with. It decides whether a hypothesis may rest
# on an item, so it is computed here and never asked of the model.

MAX_ITEMS = 8
MAX_SEARCH_TEXT = 100
_SERIES_STEPS = 12
_SEVERITIES = ["WARN", "ERROR", "FATAL"]
# A service can be quiet for a while. Only one that sent this much before is noticed when it stops.
_MIN_BEFORE_SILENCE = 10

# Replacing digits is slow on long messages, so only the first 2,000 characters are read,
# and `materialized` makes it happen once. Character 201 only tells whether a pattern was cut.
_LOGS = """
with records as materialized (
  select id, timestamp, timestamp >= %(start)s as in_window, length(message) > 2000 as is_long,
    severity, left(regexp_replace(left(message, 2000), '[0-9]+', '#', 'g'), 201) collate "C" as text
  from application_logs
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(baseline_start)s and timestamp < %(end)s
    and (%(severities)s::text[] is null or severity = any(%(severities)s))
    and (%(like)s::text is null or message ilike %(like)s)
), patterns as (
  select severity, left(text, 200) as pattern,
    bool_or(is_long or length(text) > 200) as is_cut,
    count(*) filter (where in_window) as record_count,
    count(*) filter (where not in_window) as count_before,
    min(timestamp) filter (where in_window) as first_at,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids
  from records
  group by severity, pattern
  having bool_or(in_window)
), judged as (
  select *,
    case
      when not %(has_baseline)s then null
      when count_before = 0 then severity in ('ERROR', 'FATAL') or record_count >= 3
      else abs(record_count - count_before) >= 3
        and (record_count >= 2 * count_before or 2 * record_count <= count_before)
    end as changed,
    array_position(array['FATAL', 'ERROR', 'WARN'], severity) as rank
  from patterns
), chosen as (
  select *, count(*) over () as group_count
  from judged
  order by coalesce(changed, true) desc, rank nulls last, record_count desc, pattern
  limit %(limit)s
)
select *, (
  -- The period limits this to its own days. Without it, Postgres would search every day.
  select left(message, 300) from application_logs
  where organization_id = %(organization_id)s and id = source_ids[1]
    and timestamp >= %(start)s and timestamp < %(end)s
) as excerpt
from chosen
order by coalesce(changed, true) desc, rank nulls last, record_count desc, pattern
"""

# A delta sample is itself a change, so deltas are compared by their total, gauges by their average.
# Both use numeric, because adding up extreme doubles overflows. Metrics about calls to different
# servers stay apart: otherwise one slow server would be hidden in the average of all.
_METRICS = """
with records as (
  select id, timestamp, timestamp >= %(start)s as in_window,
    name collate "C" as name, type, unit collate "C" as unit,
    left(attributes ->> 'server.address', 100) collate "C" as server, value::numeric as value
  from metric_samples
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(baseline_start)s and timestamp < %(end)s
    and value > '-Infinity' and value < 'Infinity' -- NaN sorts above Infinity
    and (%(name)s::text is null or name = %(name)s)
), metrics as (
  select name, type, unit, server,
    count(*) filter (where in_window) as record_count,
    case type when 'delta' then sum(value) filter (where in_window)
      else avg(value) filter (where in_window) end as amount,
    case type when 'delta' then sum(value) filter (where not in_window)
      else avg(value) filter (where not in_window) end as amount_before,
    max(value) filter (where in_window) as maximum,
    max(value) filter (where not in_window) as maximum_before,
    min(value) filter (where in_window) as minimum,
    min(value) filter (where not in_window) as minimum_before,
    min(timestamp) filter (where in_window) as window_first_at,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids
  from records
  group by name, type, unit, server
  having bool_or(in_window)
), judged as (
  select *,
    case
      when not %(has_baseline)s then null
      when amount_before is null then amount <> 0
      when amount = amount_before then false
      when abs(amount - amount_before) >= 0.2 * abs(amount_before) then true
      else type = 'gauge' and maximum_before > 0 and maximum >= 2 * maximum_before
    end as changed,
    case
      when amount = amount_before then 0
      when amount_before is null or amount_before = 0 then 'Infinity'
      else abs(amount - amount_before) / abs(amount_before)
    end as size,
    -- Only the maximum can have changed if the average did not.
    case when amount > amount_before
      or abs(amount - amount_before) < 0.2 * abs(amount_before) then 1 else -1 end as direction
  from metrics
), chosen as (
  select *, count(*) over () as group_count
  from judged
  order by coalesce(changed, true) desc, size desc, name, type, unit, server
  limit %(limit)s
)
select *, (
  -- When it left its earlier range for good: two values in a row, in the direction of the change,
  -- and by a tenth of the way to the most extreme one. A single value can be noise, so it counts
  -- only if it is that extreme one.
  select coalesce(
    min(timestamp) filter (where distance > 0.1 * farthest and next_distance > 0.1 * farthest),
    min(timestamp) filter (where distance = farthest)
  )
  from (
    select timestamp, distance, max(distance) over () as farthest,
      lead(distance) over (order by timestamp, id) as next_distance
    from (
      select r.timestamp, r.id, case j.direction when 1 then r.value - j.maximum_before
        else j.minimum_before - r.value end as distance
      from records r
      where r.in_window and r.name = j.name and r.type = j.type
        and r.unit is not distinct from j.unit and r.server is not distinct from j.server
    ) distances
  ) steps
  where farthest > 0
) as outside_from
from chosen j
order by coalesce(changed, true) desc, size desc, name, type, unit, server
"""

_SERIES = """
select floor(extract(epoch from timestamp - %(baseline_start)s)
    / extract(epoch from %(step)s::interval))::int as step,
  case type when 'delta' then sum(value::numeric) else avg(value::numeric) end as amount
from metric_samples
where organization_id = %(organization_id)s and service_id = %(service_id)s
  and environment_id = %(environment_id)s
  and timestamp >= %(baseline_start)s and timestamp < %(end)s
  and value > '-Infinity' and value < 'Infinity'
  and name = %(name)s and type = %(type)s and unit is not distinct from %(unit)s
  and left(attributes ->> 'server.address', 100) is not distinct from %(server)s
group by step, type
order by step
"""

_DEPLOYMENTS = """
select id, timestamp, left(version, 200) as version, status,
  left(nullif(trim(description), ''), 200) as description, count(*) over () as group_count
from deployment_events
where organization_id = %(organization_id)s and service_id = %(service_id)s
  and environment_id = %(environment_id)s
  and timestamp >= %(from)s and timestamp < %(end)s
order by timestamp desc, id
limit %(limit)s
"""

_EXISTS = """
select exists (
  select from {table}
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(from)s and timestamp < %(to)s
)
"""

_LAST_RECORD = """
select count(*) filter (where timestamp < %(start)s) as count_before, max(timestamp) as last_at,
  (array_agg(id order by timestamp desc, id))[1:1] as source_ids
from {table}
where organization_id = %(organization_id)s and service_id = %(service_id)s
  and environment_id = %(environment_id)s
  and timestamp >= %(baseline_start)s and timestamp < %(end)s
"""


@dataclass(frozen=True)
class Scope:
    """One service in one environment, and the window. The end is not part of the window."""

    organization_id: UUID
    service_id: UUID
    environment_id: UUID
    service: str
    start: datetime
    end: datetime


@dataclass(frozen=True)
class Baseline:
    """What the service sent in the period before the window, of any severity."""

    has_logs: bool
    has_metrics: bool

    @property
    def has_any(self) -> bool:
        return self.has_logs or self.has_metrics


@dataclass(frozen=True)
class Evidence:
    source: Literal["logs", "metrics", "deployments"]
    service: str
    summary: str
    excerpt: str | None
    query: dict[str, object]
    record_count: int
    source_ids: list[UUID]
    # Whether it differs from the period before the window. None without anything to compare with.
    changed: bool | None
    first_at: datetime
    # The same for the same finding, so that it is listed only once.
    key: str
    # Whether it began at `first_at`. Otherwise that is only the first time seen in the window.
    is_start: bool = True


@dataclass(frozen=True)
class Found:
    """The most telling items, and how many there were to choose from."""

    items: list[Evidence]
    total: int


NOTHING = Found([], 0)


# All of these must be called inside `tenant_transaction`. Each reads one table, except
# read_baseline, which reads metrics first: the removal of old days locks the tables in this order,
# and with another one the two could deadlock.


async def read_baseline(connection: AsyncConnection[Any], scope: Scope) -> Baseline:
    baseline_start, start, _ = _periods(scope)
    has_metrics = await _exists(connection, "metric_samples", scope, baseline_start, start)
    has_logs = await _exists(connection, "application_logs", scope, baseline_start, start)
    return Baseline(has_logs, has_metrics)


async def search_logs(
    connection: AsyncConnection[Any], scope: Scope, baseline: Baseline, contains: str | None = None
) -> Found:
    """Warnings and worse, grouped. With `contains`, any message that has this text."""
    severities = None if contains else _SEVERITIES
    rows = await _fetch(
        connection,
        _LOGS,
        scope,
        severities=severities,
        like=_like_pattern(contains) if contains else None,
        # A service that sent only metrics was there too, so a first error is new.
        has_baseline=baseline.has_any,
    )
    items = []
    for row in rows:
        severity, pattern = row["severity"], row["pattern"]
        text = json.dumps(pattern + ("…" if row["is_cut"] else ""), ensure_ascii=False)
        same = ", about the same as before" if row["changed"] is False else ""
        query: dict[str, object] = {"pattern": pattern, "severities": [severity]}
        if contains:
            query["contains"] = contains
        items.append(
            Evidence(
                source="logs",
                service=scope.service,
                summary=f"{severity} {row['record_count']} x {text}, {row['count_before']} before, "
                f"first at {_clock(row['first_at'])}{same}",
                excerpt=row["excerpt"],
                query=_query("logs", scope, **query),
                record_count=row["record_count"],
                source_ids=row["source_ids"],
                changed=row["changed"],
                first_at=row["first_at"],
                key=f"logs:{scope.service_id}:{severity}:{pattern}",
                is_start=row["count_before"] == 0,
            )
        )
    return Found(items, _group_count(rows))


async def list_metrics(connection: AsyncConnection[Any], scope: Scope, baseline: Baseline) -> Found:
    rows = await _read_metrics(connection, scope, baseline)
    return Found([_metric_evidence(row, scope) for row in rows], _group_count(rows))


async def get_metric_timeseries(
    connection: AsyncConnection[Any], scope: Scope, baseline: Baseline, name: str
) -> Found:
    """One metric in steps of equal length, from the start of the baseline to the end."""
    rows = await _read_metrics(connection, scope, baseline, name)
    baseline_start, start, end = _periods(scope)
    step = (end - baseline_start) / _SERIES_STEPS
    items = []
    for row in rows[:3]:
        amounts = {
            point["step"]: _readable(point["amount"], None)
            for point in await _fetch(
                connection,
                _SERIES,
                scope,
                step=step,
                name=name,
                type=row["type"],
                unit=row["unit"],
                server=row["server"],
            )
        }
        # Without a value, a step is shown as a dash.
        values = ", ".join(amounts.get(number, "-") for number in range(_SERIES_STEPS))
        evidence = _metric_evidence(row, scope)
        unit = f" in {row['unit']}" if row["unit"] else ""
        same = ", about the same as before" if row["changed"] is False else ""
        measure = "totals" if row["type"] == "delta" else "averages"
        items.append(
            Evidence(
                source="metrics",
                service=scope.service,
                summary=f"{_metric_name(row)} ({row['type']}): {measure}{unit} every "
                f"{_duration(step)} from {_clock(baseline_start)}: {values}. "
                f"The window starts at {_clock(start)}{same}",
                excerpt=None,
                query={**evidence.query, "stepSeconds": step.total_seconds()},
                record_count=evidence.record_count,
                source_ids=evidence.source_ids,
                changed=evidence.changed,
                first_at=evidence.first_at,
                is_start=evidence.is_start,
                key=f"series:{evidence.key}",
            )
        )
    return Found(items, _group_count(rows))


async def get_deployment_history(connection: AsyncConnection[Any], scope: Scope) -> Found:
    """Deployments in the window and before it, for as long as the window but at least an hour."""
    _, start, end = _periods(scope)
    earliest = start - max(end - start, timedelta(hours=1))
    parameters = {"from": earliest}
    rows = await _fetch(connection, _DEPLOYMENTS, scope, **parameters)
    items = []
    for row in rows:
        minutes = round(abs((row["timestamp"] - start).total_seconds()) / 60)
        side = "after" if row["timestamp"] >= start else "before"
        about = (
            f": {json.dumps(row['description'], ensure_ascii=False)}" if row["description"] else ""
        )
        version = json.dumps(row["version"], ensure_ascii=False)
        items.append(
            Evidence(
                source="deployments",
                service=scope.service,
                summary=f"deployment of version {version} ({row['status']}) at "
                f"{_clock(row['timestamp'])}, {minutes} minutes {side} the window started{about}",
                excerpt=None,
                query={
                    "source": "deployments",
                    "service": scope.service,
                    "period": describe_period(earliest, end),
                },
                record_count=1,
                source_ids=[row["id"]],
                changed=True,
                first_at=row["timestamp"],
                key=f"deployment:{row['id']}",
            )
        )
    return Found(items, _group_count(rows))


async def find_silence(
    connection: AsyncConnection[Any],
    scope: Scope,
    table: Literal["metric_samples", "application_logs"],
) -> Found:
    """Whether the service sent nothing of a kind in the last quarter, although it did before."""
    _, start, end = _periods(scope)
    if await _exists(connection, table, scope, end - (end - start) / 4, end):
        return NOTHING
    [row] = await _fetch(connection, _LAST_RECORD.format(table=table), scope)
    if row["count_before"] < _MIN_BEFORE_SILENCE:
        return NOTHING
    source: Literal["logs", "metrics"] = "logs" if table == "application_logs" else "metrics"
    item = Evidence(
        source=source,
        service=scope.service,
        summary=f"no {source} since {_clock(row['last_at'])}, "
        f"but {row['count_before']} in the period before the window",
        excerpt=None,
        query=_query(source, scope, silent=True),
        record_count=row["count_before"],
        source_ids=row["source_ids"],
        changed=True,
        first_at=max(row["last_at"], start),
        key=f"silence:{source}:{scope.service_id}",
    )
    return Found([item], 1)


async def _read_metrics(
    connection: AsyncConnection[Any], scope: Scope, baseline: Baseline, name: str | None = None
) -> list[DictRow]:
    # Without any metric before, it was the sending that started, not what is measured.
    return await _fetch(connection, _METRICS, scope, name=name, has_baseline=baseline.has_metrics)


async def _fetch(
    connection: AsyncConnection[Any], statement: str, scope: Scope, **parameters: object
) -> list[DictRow]:
    baseline_start, start, end = _periods(scope)
    async with connection.cursor(row_factory=dict_row) as cursor:
        await cursor.execute(
            statement.encode(),
            {
                "organization_id": scope.organization_id,
                "service_id": scope.service_id,
                "environment_id": scope.environment_id,
                "baseline_start": baseline_start,
                "start": start,
                "end": end,
                "limit": MAX_ITEMS,
                **parameters,
            },
        )
        return await cursor.fetchall()


async def _exists(
    connection: AsyncConnection[Any], table: str, scope: Scope, from_: datetime, to: datetime
) -> bool:
    period = {"from": from_, "to": to}
    [row] = await _fetch(connection, _EXISTS.format(table=table), scope, **period)
    return bool(row["exists"])


def _group_count(rows: list[DictRow]) -> int:
    return rows[0]["group_count"] if rows else 0


def _like_pattern(text: str) -> str:
    """Any message with this text. A number in it stands for any number, as in the patterns."""
    parts: list[str] = []
    for char in text[:MAX_SEARCH_TEXT]:
        if char in "0123456789":
            if not parts or parts[-1] != "%":
                parts.append("%")
        else:
            parts.append("\\" + char if char in "%_\\" else char)
    return "%" + "".join(parts) + "%"


def _periods(scope: Scope) -> tuple[datetime, datetime, datetime]:
    """Return the start of the baseline, and the start and end of the window."""
    # In UTC, because subtracting local times ignores a clock change between them.
    start, end = scope.start.astimezone(UTC), scope.end.astimezone(UTC)
    return start - (end - start), start, end


def describe_period(start: datetime, end: datetime) -> dict[str, str]:
    return {"from": utc_text(start), "to": utc_text(end)}


def utc_text(time: datetime) -> str:
    return time.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _clock(time: datetime) -> str:
    return time.astimezone(UTC).strftime("%H:%M")


def _duration(length: timedelta) -> str:
    minutes = length.total_seconds() / 60
    return f"{minutes:g} minutes" if minutes >= 1 else f"{length.total_seconds():g} seconds"


def _query(source: str, scope: Scope, **fields: object) -> dict[str, object]:
    baseline_start, start, end = _periods(scope)
    return {
        "source": source,
        "service": scope.service,
        **fields,
        "window": describe_period(start, end),
        "baseline": describe_period(baseline_start, start),
    }


def _metric_name(row: DictRow) -> str:
    """With the server that it is about. Only the server can hold any text."""
    if row["server"] is None:
        return str(row["name"])
    return f"{row['name']} to {json.dumps(row['server'], ensure_ascii=False)}"


def _metric_evidence(row: DictRow, scope: Scope) -> Evidence:
    unit = row["unit"]
    measure = "total" if row["type"] == "delta" else "average"
    parts = [f"{measure} {_readable(row['amount'], unit)}"]
    if row["type"] == "gauge":
        parts.append(f"maximum {_readable(row['maximum'], unit)}")
    if row["amount_before"] is None:
        parts.append("no earlier values")
    else:
        parts.append(f"{measure} before {_readable(row['amount_before'], unit)}")
    if row["changed"] is False:
        parts.append("about the same as before")
    elif row["changed"] and row["outside_from"]:
        parts.append(f"outside its earlier range from {_clock(row['outside_from'])}")
    names = [row["name"], row["type"], unit, row["server"]]
    query: dict[str, object] = {"name": row["name"], "type": row["type"], "unit": unit}
    if row["server"] is not None:
        query["server"] = row["server"]
    return Evidence(
        source="metrics",
        service=scope.service,
        summary=f"{_metric_name(row)} ({row['type']}): {', '.join(parts)}",
        excerpt=None,
        query=_query("metrics", scope, **query),
        record_count=row["record_count"],
        source_ids=row["source_ids"],
        changed=row["changed"],
        first_at=row["outside_from"] or row["window_first_at"],
        is_start=row["outside_from"] is not None,
        key=f"metrics:{scope.service_id}:{json.dumps(names)}",
    )


def _readable(value: Decimal, unit: str | None) -> str:
    """Round to a whole number or four digits. A float could not hold every value."""
    if value == 0:
        text = "0"
    elif 1000 <= abs(value) < 10**15:
        text = f"{value:.0f}"
    else:
        digits, exponent_mark, exponent = f"{value:.4g}".partition("e")
        if "." in digits:
            digits = digits.rstrip("0").rstrip(".")
        text = digits + exponent_mark + exponent
    return f"{text} {unit}" if unit else text
