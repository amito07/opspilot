from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.rows import DictRow, dict_row

# Both queries read the window and the baseline, the equally long period just before it.
# They group in the database, so memory use here does not depend on the number of records.

_LOGS = """
with records as (
  select id, timestamp, timestamp >= %(start)s as in_window,
    left(regexp_replace(message, '[0-9]+', '#', 'g'), 200) collate "C" as pattern
  from application_logs
  where organization_id = %(organization_id)s and service_id = %(service_id)s
    and environment_id = %(environment_id)s
    and timestamp >= %(baseline_start)s and timestamp < %(end)s
    and severity in ('WARN', 'ERROR', 'FATAL')
), patterns as (
  select pattern,
    count(*) filter (where in_window) as record_count,
    count(*) filter (where not in_window) as count_before,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids
  from records
  group by pattern
  having bool_or(in_window)
  order by record_count desc, pattern
  limit 5
)
select *, (select left(message, 300) from application_logs where id = source_ids[1]) as excerpt
from patterns
order by record_count desc, pattern
"""

# Averages use numeric, because adding up extreme doubles overflows.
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
    avg(value) filter (where in_window) as average,
    max(value) filter (where in_window) as maximum,
    avg(value) filter (where not in_window) as average_before,
    (array_agg(id order by timestamp, id) filter (where in_window))[1:5] as source_ids
  from records
  group by name, type, unit
  having bool_or(in_window)
)
select *
from metrics
order by
  case
    when average = average_before then 0
    when average_before = 0 then 'Infinity'
    else abs(average - average_before) / abs(average_before)
  end desc nulls last,
  name, type, unit
limit 5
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


async def collect_evidence(connection: AsyncConnection[Any], scope: Scope) -> list[Evidence]:
    """Compare the window with the period before it. Call this inside `tenant_transaction`."""
    baseline_start = scope.start - (scope.end - scope.start)
    parameters = {
        "organization_id": scope.organization_id,
        "service_id": scope.service_id,
        "environment_id": scope.environment_id,
        "baseline_start": baseline_start,
        "start": scope.start,
        "end": scope.end,
    }
    periods: dict[str, object] = {
        "window": describe_period(scope.start, scope.end),
        "baseline": describe_period(baseline_start, scope.start),
    }
    async with connection.cursor(row_factory=dict_row) as cursor:
        logs = await (await cursor.execute(_LOGS, parameters)).fetchall()
        metrics = await (await cursor.execute(_METRICS, parameters)).fetchall()

    return [_log_evidence(f"E{number}", row, periods) for number, row in enumerate(logs, 1)] + [
        _metric_evidence(f"E{number}", row, periods)
        for number, row in enumerate(metrics, len(logs) + 1)
    ]


def describe_period(start: datetime, end: datetime) -> dict[str, str]:
    return {"from": _utc_text(start), "to": _utc_text(end)}


def _utc_text(time: datetime) -> str:
    return time.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _log_evidence(label: str, row: DictRow, periods: dict[str, object]) -> Evidence:
    return Evidence(
        label=label,
        source="logs",
        summary=f'{row["record_count"]} x "{row["pattern"]}", {row["count_before"]} before',
        excerpt=row["excerpt"],
        query={"source": "logs", "pattern": row["pattern"], **periods},
        record_count=row["record_count"],
        source_ids=row["source_ids"],
    )


def _metric_evidence(label: str, row: DictRow, periods: dict[str, object]) -> Evidence:
    unit = row["unit"]
    average_before = row["average_before"]
    before = (
        "no earlier values"
        if average_before is None
        else f"average before {_readable(average_before, unit)}"
    )
    return Evidence(
        label=label,
        source="metrics",
        summary=(
            f"{row['name']} ({row['type']}): average {_readable(row['average'], unit)}, "
            f"maximum {_readable(row['maximum'], unit)}, {before}"
        ),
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
    """Round to a whole number or four digits. A float could not hold every average."""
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
