from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.rows import DictRow, dict_row

# Both queries read the window and the baseline, the equally long period just before it.
# They group in the database, so memory use here does not depend on the number of records.
# `group_count` counts all groups, because it is computed before the limit.

_SEVERITIES = ["WARN", "ERROR", "FATAL"]

# Replacing digits is slow on long messages, so only the first 2,000 characters are read,
# and `materialized` makes it happen once. Character 201 only tells whether a pattern was cut.
_LOGS = """
with records as materialized (
  select id, timestamp, timestamp >= %(start)s as in_window, length(message) > 2000 as is_long,
    left(regexp_replace(left(message, 2000), '[0-9]+', '#', 'g'), 201) collate "C" as text
  from application_logs
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(baseline_start)s and timestamp < %(end)s
    and severity = any(%(severities)s)
), patterns as (
  select left(text, 200) as pattern,
    bool_or(is_long or length(text) > 200) as is_cut,
    count(*) filter (where in_window) as record_count,
    count(*) filter (where not in_window) as count_before,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids,
    count(*) over () as group_count
  from records
  group by pattern
  having bool_or(in_window)
  order by record_count desc, pattern
  limit 5
)
select *, (
  -- The period limits this to its own days. Without it, Postgres would search every day.
  select left(message, 300) from application_logs
  where organization_id = %(organization_id)s and id = source_ids[1]
    and timestamp >= %(start)s and timestamp < %(end)s
) as excerpt
from patterns
order by record_count desc, pattern
"""

# A delta sample is itself a change, so deltas are compared by their total, gauges by their average.
# Both use numeric, because adding up extreme doubles overflows.
_METRICS = """
with records as (
  select id, timestamp, timestamp >= %(start)s as in_window,
    name collate "C" as name, type, unit collate "C" as unit, value::numeric as value
  from metric_samples
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(baseline_start)s and timestamp < %(end)s
    and value > '-Infinity' and value < 'Infinity' -- NaN sorts above Infinity
), metrics as (
  select name, type, unit,
    count(*) filter (where in_window) as record_count,
    case type when 'delta' then sum(value) filter (where in_window)
      else avg(value) filter (where in_window) end as amount,
    case type when 'delta' then sum(value) filter (where not in_window)
      else avg(value) filter (where not in_window) end as amount_before,
    max(value) filter (where in_window) as maximum,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids
  from records
  group by name, type, unit
  having bool_or(in_window)
)
select *, count(*) over () as group_count
from metrics
order by
  case
    when amount = amount_before then 0
    when amount_before = 0 then 'Infinity'
    else abs(amount - amount_before) / abs(amount_before)
  end desc nulls last,
  name, type, unit
limit 5
"""

_HAS_TELEMETRY = """
select
  exists (
    select from metric_samples
    where organization_id = %(organization_id)s and service_id = %(service_id)s
      and environment_id = %(environment_id)s
      and timestamp >= %(start)s and timestamp < %(end)s
  ) or exists (
    select from application_logs
    where organization_id = %(organization_id)s and service_id = %(service_id)s
      and environment_id = %(environment_id)s
      and timestamp >= %(start)s and timestamp < %(end)s
  )
"""


@dataclass(frozen=True)
class Scope:
    """What an investigation may read. The end is not part of the window."""

    organization_id: UUID
    service_id: UUID
    environment_id: UUID
    start: datetime
    end: datetime


@dataclass(frozen=True)
class Evidence:
    label: str
    source: Literal["logs", "metrics"]
    summary: str
    excerpt: str | None
    query: dict[str, object]
    record_count: int
    source_ids: list[UUID]


@dataclass(frozen=True)
class CollectedEvidence:
    """The most telling items, and how many log patterns and metrics they were chosen from."""

    items: list[Evidence]
    pattern_count: int
    metric_count: int


async def collect_evidence(connection: AsyncConnection[Any], scope: Scope) -> CollectedEvidence:
    """Compare the window with the period before it. Call this inside `tenant_transaction`."""
    baseline_start, start, end = _periods(scope)
    parameters = {
        "organization_id": scope.organization_id,
        "service_id": scope.service_id,
        "environment_id": scope.environment_id,
        "baseline_start": baseline_start,
        "start": start,
        "end": end,
        "severities": _SEVERITIES,
    }
    periods: dict[str, object] = {
        "window": describe_period(start, end),
        "baseline": describe_period(baseline_start, start),
    }
    async with connection.cursor(row_factory=dict_row) as cursor:
        # Metrics first, here and in _HAS_TELEMETRY: the removal of old days locks the tables
        # in this order, and with another one the two could deadlock.
        metrics = await (await cursor.execute(_METRICS, parameters)).fetchall()
        logs = await (await cursor.execute(_LOGS, parameters)).fetchall()

    items = [_log_evidence(f"E{number}", row, periods) for number, row in enumerate(logs, 1)] + [
        _metric_evidence(f"E{number}", row, periods)
        for number, row in enumerate(metrics, len(logs) + 1)
    ]
    return CollectedEvidence(items, _group_count(logs), _group_count(metrics))


def _group_count(rows: list[DictRow]) -> int:
    return rows[0]["group_count"] if rows else 0


async def has_baseline(connection: AsyncConnection[Any], scope: Scope) -> bool:
    """Whether the service sent anything, of any severity, in the period before the window."""
    baseline_start, start, _ = _periods(scope)
    cursor = await connection.execute(
        _HAS_TELEMETRY,
        {
            "organization_id": scope.organization_id,
            "service_id": scope.service_id,
            "environment_id": scope.environment_id,
            "start": baseline_start,
            "end": start,
        },
    )
    row = await cursor.fetchone()
    return row is not None and bool(row[0])


def _periods(scope: Scope) -> tuple[datetime, datetime, datetime]:
    """Return the start of the baseline, and the start and end of the window."""
    # In UTC, because subtracting local times ignores a clock change between them.
    start, end = scope.start.astimezone(UTC), scope.end.astimezone(UTC)
    return start - (end - start), start, end


def describe_period(start: datetime, end: datetime) -> dict[str, str]:
    return {"from": _utc_text(start), "to": _utc_text(end)}


def _utc_text(time: datetime) -> str:
    return time.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _log_evidence(label: str, row: DictRow, periods: dict[str, object]) -> Evidence:
    pattern = row["pattern"] + ("…" if row["is_cut"] else "")
    return Evidence(
        label=label,
        source="logs",
        summary=f'{row["record_count"]} x "{pattern}", {row["count_before"]} before',
        excerpt=row["excerpt"],
        query={
            "source": "logs",
            "pattern": row["pattern"],
            "severities": _SEVERITIES,
            **periods,
        },
        record_count=row["record_count"],
        source_ids=row["source_ids"],
    )


def _metric_evidence(label: str, row: DictRow, periods: dict[str, object]) -> Evidence:
    unit = row["unit"]
    measure = "total" if row["type"] == "delta" else "average"
    parts = [f"{measure} {_readable(row['amount'], unit)}"]
    if row["type"] == "gauge":
        parts.append(f"maximum {_readable(row['maximum'], unit)}")
    if row["amount_before"] is None:
        parts.append("no earlier values")
    else:
        parts.append(f"{measure} before {_readable(row['amount_before'], unit)}")
    return Evidence(
        label=label,
        source="metrics",
        summary=f"{row['name']} ({row['type']}): {', '.join(parts)}",
        excerpt=None,
        query={
            "source": "metrics",
            "name": row["name"],
            "type": row["type"],
            "unit": unit,
            **periods,
        },
        record_count=row["record_count"],
        source_ids=row["source_ids"],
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
