import re
from collections.abc import Coroutine
from dataclasses import dataclass, replace
from typing import Any, Literal, TypeIs

from psycopg import AsyncConnection
from psycopg.errors import QueryCanceled

from app.evidence import (
    MAX_SEARCH_TEXT,
    NOTHING,
    Baseline,
    Found,
    Scope,
    find_silence,
    get_deployment_history,
    get_metric_timeseries,
    list_metrics,
    read_baseline,
    search_logs,
)
from app.llm import ToolCall
from app.tenant import tenant_transaction

MAX_NEIGHBOURS = 20

# The same rule as for incoming metrics in apps/api/src/ingestion/records.ts.
_METRIC_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_./-]{0,127}")

_TOOLS: dict[str, tuple[str, dict[str, dict[str, object]], list[str]]] = {
    "search_logs": (
        "Log messages of a service, grouped, with their count in the period before. Without "
        "`contains`, only warnings and errors. With it, messages of any severity that have this "
        "text.",
        {
            "contains": {
                "type": "string",
                "description": "a short text from a message, in which a number stands for any",
            }
        },
        [],
    ),
    "list_metrics": ("The metrics of a service, compared with the period before.", {}, []),
    "get_metric_timeseries": (
        "One metric of a service over time.",
        {"name": {"type": "string", "description": "the exact name of the metric"}},
        ["name"],
    ),
    "get_deployment_history": (
        "Deployments of a service in the window and shortly before it.",
        {},
        [],
    ),
}

type Problem = Literal["unknown_tool", "invalid_arguments", "out_of_scope", "too_slow"]


@dataclass(frozen=True)
class ToolResult:
    found: Found
    problem: Problem | None = None


@dataclass(frozen=True)
class Neighbour:
    """A service that the incident's service calls, or that calls it, or both."""

    name: str
    is_called: bool
    is_caller: bool


class Toolbox:
    """What the model may look at. Everything it reads belongs to one of the scopes given here."""

    def __init__(
        self,
        connection: AsyncConnection[Any],
        own: Scope,
        others: list[Scope],
        neighbours: list[Neighbour],
        gaps: list[str],
    ) -> None:
        self._connection = connection
        self._own = own
        self._scopes = {scope.service: scope for scope in [own, *others]}
        self._baselines: dict[str, Baseline] = {}
        self.neighbours = neighbours
        self.gaps = gaps

    @property
    def services(self) -> list[str]:
        return list(self._scopes)

    def called_services(self) -> list[str]:
        """Those that the incident's service calls and that can be read."""
        return [
            other.name
            for other in self.neighbours
            if other.is_called and other.name in self._scopes
        ]

    def schemas(self) -> list[dict[str, object]]:
        """The tools as a model is told about them. No parameter names an organization or a time."""
        return [
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": description,
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "service": {"type": "string", "enum": self.services},
                            **parameters,
                        },
                        "required": ["service", *required],
                    },
                },
            }
            for name, (description, parameters, required) in _TOOLS.items()
        ]

    async def run(self, call: ToolCall) -> ToolResult:
        """Check the call and read. Whatever the model asks for, this never raises for it."""
        if call.name not in _TOOLS:
            return ToolResult(NOTHING, "unknown_tool")
        _, parameters, required = _TOOLS[call.name]
        # Some models send the optional ones as null or empty.
        arguments = {
            name: value for name, value in call.arguments.items() if value not in (None, "")
        }
        if not arguments.keys() <= {"service", *parameters} or not arguments.keys() >= {
            "service",
            *required,
        }:
            return ToolResult(NOTHING, "invalid_arguments")
        service = arguments["service"]
        scope = self._scopes.get(service) if isinstance(service, str) else None
        if scope is None:
            return ToolResult(NOTHING, "out_of_scope")
        contains, name = arguments.get("contains"), arguments.get("name")
        if contains is not None and not _is_search_text(contains):
            return ToolResult(NOTHING, "invalid_arguments")
        if name is not None and not (isinstance(name, str) and _METRIC_NAME.fullmatch(name)):
            return ToolResult(NOTHING, "invalid_arguments")
        return await self._read(call.name, scope, contains, name)

    async def check_silence(self) -> ToolResult:
        """Whether the incident's service stopped sending. The model cannot ask for this."""
        results = [
            await self._read("metrics_silence", self._own),
            await self._read("logs_silence", self._own),
        ]
        problem = next((result.problem for result in results if result.problem), None)
        items = [item for result in results for item in result.found.items]
        return ToolResult(Found(items, len(items)), problem)

    async def _read(
        self, tool: str, scope: Scope, contains: str | None = None, name: str | None = None
    ) -> ToolResult:
        connection = self._connection
        try:
            # In a transaction of its own, because of the order of the locks in app/evidence.py.
            if scope.service not in self._baselines:
                async with tenant_transaction(connection, scope.organization_id):
                    self._baselines[scope.service] = await read_baseline(connection, scope)
            baseline = self._baselines[scope.service]
            reading: Coroutine[Any, Any, Found]
            match tool:
                case "search_logs":
                    reading = search_logs(connection, scope, baseline, contains)
                case "list_metrics":
                    reading = list_metrics(connection, scope, baseline)
                case "get_metric_timeseries":
                    reading = get_metric_timeseries(connection, scope, baseline, name or "")
                case "get_deployment_history":
                    reading = get_deployment_history(connection, scope)
                case "metrics_silence":
                    reading = find_silence(connection, scope, "metric_samples")
                case _:
                    reading = find_silence(connection, scope, "application_logs")
            return ToolResult(await self._in_transaction(scope, reading))
        except QueryCanceled:
            return ToolResult(NOTHING, "too_slow")

    async def _in_transaction(self, scope: Scope, reading: Coroutine[Any, Any, Found]) -> Found:
        try:
            async with tenant_transaction(self._connection, scope.organization_id):
                return await reading
        finally:
            reading.close()  # if the transaction could not start

    def has_sent_before(self) -> bool:
        """Whether the incident's service sent anything in the period before the window."""
        baseline = self._baselines.get(self._own.service)
        return baseline is None or baseline.has_any


async def open_toolbox(connection: AsyncConnection[Any], scope: Scope) -> Toolbox:
    """Find the services next to this one, in the environment with the same name."""
    async with tenant_transaction(connection, scope.organization_id):
        cursor = await connection.execute(
            "select s.id, s.name, e.id, bool_or(d.is_called), bool_or(not d.is_called) from ("
            "  select depends_on_id as other_id, true as is_called from service_dependencies"
            "  where organization_id = %(organization)s and service_id = %(service)s"
            "  union all select service_id, false from service_dependencies"
            "  where organization_id = %(organization)s and depends_on_id = %(service)s"
            ") d join services s on s.organization_id = %(organization)s and s.id = d.other_id "
            "left join service_environments e on e.organization_id = s.organization_id "
            "  and e.service_id = s.id and e.name = (select name from service_environments "
            "    where organization_id = %(organization)s and id = %(environment)s) "
            "where s.id <> %(service)s group by s.id, s.name, e.id "
            # Those that it calls first, because they are the more likely causes.
            "order by bool_or(d.is_called) desc, s.name",
            {
                "organization": scope.organization_id,
                "service": scope.service_id,
                "environment": scope.environment_id,
            },
        )
        rows = await cursor.fetchall()
    others, neighbours, gaps = [], [], []
    for service_id, name, environment_id, is_called, is_caller in rows[:MAX_NEIGHBOURS]:
        neighbours.append(Neighbour(name, is_called, is_caller))
        if environment_id is None:
            gaps.append(f"{name} could not be checked, because it has no environment of this name")
        else:
            others.append(
                replace(scope, service_id=service_id, environment_id=environment_id, service=name)
            )
    if len(rows) > MAX_NEIGHBOURS:
        gaps.append(f"Only {MAX_NEIGHBOURS} of {len(rows)} connected services could be checked")
    return Toolbox(connection, scope, others, neighbours, gaps)


def _is_search_text(value: object) -> TypeIs[str]:
    if not isinstance(value, str) or "\0" in value:
        return False
    # A number stands for any number, so alone it would find everything.
    if not value[:MAX_SEARCH_TEXT].strip(" \t\r\n0123456789"):
        return False
    try:
        value[:MAX_SEARCH_TEXT].encode()
    except UnicodeEncodeError:  # half of a character, which the database refuses
        return False
    return True
