import asyncio
import json
import secrets
from collections.abc import AsyncIterator, Iterator, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple
from uuid import UUID

import psycopg
import pytest
from psycopg.types.json import Jsonb

from app.evidence import Scope
from app.llm import Reply, ToolCall

# `pnpm db:test` recreates this database. The API tests run at the same time and use another one.
ADMIN_URL = "postgresql://opspilot:opspilot_dev@127.0.0.1:5435/opspilot_worker_test"
WORKER_URL = "postgresql://opspilot_worker:worker_dev@127.0.0.1:5435/opspilot_worker_test"


class Organizations(NamedTuple):
    a: UUID
    b: UUID


@pytest.fixture
def anyio_backend() -> tuple[str, dict[str, object]]:
    # Async psycopg does not support the default event loop on Windows.
    return "asyncio", {"loop_factory": asyncio.SelectorEventLoop}


@pytest.fixture
async def worker() -> AsyncIterator[psycopg.AsyncConnection]:
    async with await psycopg.AsyncConnection.connect(WORKER_URL, autocommit=True) as connection:
        yield connection


def create_organization(admin: psycopg.Connection, service_name: str) -> UUID:
    row = admin.execute(
        "insert into organizations (name) values (%s) returning id", [secrets.token_hex(8)]
    ).fetchone()
    assert row
    admin.execute(
        "insert into services (organization_id, name) values (%s, %s)", [row[0], service_name]
    )
    return row[0]


@pytest.fixture
def orgs() -> Iterator[Organizations]:
    """Two organizations with one service each. Only these rows are removed afterwards."""
    with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
        created = Organizations(
            create_organization(admin, "a-service"), create_organization(admin, "b-service")
        )
        yield created
        ids = list(created)
        admin.execute("delete from services where organization_id = any(%s)", [ids])
        admin.execute("delete from organizations where id = any(%s)", [ids])


START = datetime(2026, 12, 29, 10, 0, tzinfo=UTC)
LENGTH = timedelta(minutes=30)
END = START + LENGTH
DURING = START + timedelta(minutes=5)
BEFORE = START - timedelta(minutes=5)


class ScriptedProvider:
    """A model that answers as told. The last answer repeats. After the last checks come none."""

    is_test = False
    model = "qwen3.5:4b"

    def __init__(
        self,
        *answers: str | Exception,
        checks: Sequence[list[ToolCall] | Exception] = (),
        tokens: int = 0,
    ) -> None:
        self.answers = list(answers)
        self.checks = list(checks)
        self.tokens = tokens
        # What each call was sent: the kind, the instructions and the data.
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    @property
    def kinds(self) -> list[str]:
        return [kind for kind, _, _ in self.calls]

    async def choose_checks(
        self, instructions: str, data: str, tools: list[dict[str, object]]
    ) -> Reply[list[ToolCall]]:
        self.calls.append(("checks", instructions, json.loads(data)))
        chosen = self.checks.pop(0) if self.checks else []
        if isinstance(chosen, Exception):
            raise chosen
        return Reply(chosen, self.tokens, 0)

    async def analyze(self, instructions: str, data: str, schema: dict[str, object]) -> Reply[str]:
        self.calls.append(("answer", instructions, json.loads(data)))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return Reply(answer, self.tokens, 0)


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


class Place(NamedTuple):
    """Where telemetry belongs."""

    organization_id: UUID
    service_id: UUID
    environment_id: UUID


class Telemetry:
    def __init__(self, admin: psycopg.Connection, place: Place, elsewhere: list[Place]) -> None:
        self.admin = admin
        self.place = place
        self.elsewhere = elsewhere
        self.scope = Scope(*place, service=self.service_name(place), start=START, end=END)

    def service_name(self, place: Place) -> str:
        row = self.admin.execute(
            "select name from services where id = %s", [place.service_id]
        ).fetchone()
        assert row
        return row[0]

    def create_day(self, at: datetime) -> None:
        # Setup creates only the days around today, and these tests use fixed dates.
        self.admin.execute("select telemetry.create_day(%s)", [at.astimezone(UTC).date()])

    def log(
        self,
        message: str,
        at: datetime = DURING,
        severity: str = "ERROR",
        place: Place | None = None,
    ) -> UUID:
        self.create_day(at)
        row = self.admin.execute(
            "insert into application_logs "
            "(organization_id, service_id, environment_id, timestamp, severity, message) "
            "values (%s, %s, %s, %s, %s, %s) returning id",
            [*(place or self.place), at, severity, message],
        ).fetchone()
        assert row
        return row[0]

    def metric(
        self,
        name: str,
        value: float,
        at: datetime = DURING,
        kind: str = "gauge",
        unit: str | None = "ms",
        place: Place | None = None,
        server: str | None = None,
    ) -> UUID:
        self.create_day(at)
        row = self.admin.execute(
            "insert into metric_samples "
            "(organization_id, service_id, environment_id, timestamp, name, type, value, unit, "
            "attributes) values (%s, %s, %s, %s, %s, %s, %s, %s, %s) returning id",
            [
                *(place or self.place),
                at,
                name,
                kind,
                value,
                unit,
                Jsonb({"server.address": server} if server else {}),
            ],
        ).fetchone()
        assert row
        return row[0]

    def deployment(
        self,
        version: str,
        at: datetime = DURING,
        description: str | None = None,
        status: str = "succeeded",
        place: Place | None = None,
    ) -> UUID:
        self.create_day(at)
        return insert_id(
            self.admin,
            "insert into deployment_events "
            "(organization_id, service_id, environment_id, timestamp, version, status, description)"
            " values (%s, %s, %s, %s, %s, %s, %s) returning id",
            [*(place or self.place), at, version, status, description],
        )

    def follow_up(self, parent_id: UUID, note: str | None) -> UUID:
        """Queue another investigation of the same incident, as the API does."""
        investigation_id = insert_id(
            self.admin,
            "insert into investigations "
            "(organization_id, incident_id, parent_investigation_id, note) "
            "select organization_id, incident_id, id, %s from investigations where id = %s "
            "returning id",
            [note, parent_id],
        )
        self.admin.execute(
            "insert into jobs (organization_id, investigation_id) values (%s, %s)",
            [self.place.organization_id, investigation_id],
        )
        return investigation_id

    def review(self, hypothesis_id: UUID, decision: str) -> None:
        self.admin.execute(
            "insert into hypothesis_reviews "
            "(organization_id, investigation_id, hypothesis_id, reviewer_id, decision, note) "
            "select organization_id, investigation_id, id, gen_random_uuid(), %s, 'a private note' "
            "from investigation_hypotheses where id = %s",
            [decision, hypothesis_id],
        )

    def start_investigation(self, title: str = "Checkout is slow") -> UUID:
        """Create an incident and a queued investigation, as the operator command does."""
        organization_id = self.place.organization_id
        incident_id = insert_id(
            self.admin,
            "insert into incidents (organization_id, service_id, environment_id, title, severity, "
            "window_start, window_end, number) select %s, %s, %s, %s, 'sev2', %s, %s, "
            "coalesce(max(number), 0) + 1 from incidents where organization_id = %s returning id",
            [*self.place, title, START, END, organization_id],
        )
        investigation_id = insert_id(
            self.admin,
            "insert into investigations (organization_id, incident_id) "
            "values (%s, %s) returning id",
            [organization_id, incident_id],
        )
        self.admin.execute(
            "insert into jobs (organization_id, investigation_id) values (%s, %s)",
            [organization_id, investigation_id],
        )
        return investigation_id

    def status(self, investigation_id: UUID) -> tuple[str, str | None, str]:
        """The status and error code of the investigation, and the status of its job."""
        row = self.admin.execute(
            "select v.status, v.error_code, j.status from investigations v "
            "join jobs j on j.investigation_id = v.id where v.id = %s",
            [investigation_id],
        ).fetchone()
        assert row
        return row[0], row[1], row[2]

    def expire_lease(self, investigation_id: UUID) -> None:
        """As if its worker had not been heard of for a minute."""
        self.admin.execute(
            "update jobs set lease_expires_at = now() where investigation_id = %s",
            [investigation_id],
        )

    def cancel(self, investigation_id: UUID) -> None:
        """What the API does when a person cancels."""
        with self.admin.transaction():
            self.admin.execute(
                "select set_config('app.org_id', %s, true)", [str(self.place.organization_id)]
            )
            self.admin.execute("select app.cancel_investigation(%s)", [investigation_id])

    def saved_investigation(self, columns: str, investigation_id: UUID) -> list[tuple[Any, ...]]:
        return self.admin.execute(
            f"select {columns} from investigations where id = %s",  # noqa: S608
            [investigation_id],
        ).fetchall()

    def attempts(self, investigation_id: UUID) -> int:
        return self.saved("jobs", "attempts", investigation_id)[0][0]

    def saved(self, table: str, columns: str, investigation_id: UUID) -> list[tuple[Any, ...]]:
        return self.admin.execute(
            f"select {columns} from {table} where investigation_id = %s order by id",  # noqa: S608
            [investigation_id],
        ).fetchall()


def insert_id(admin: psycopg.Connection, statement: str, values: list[object]) -> UUID:
    row = admin.execute(statement, values).fetchone()
    assert row
    return row[0]


def add_environment(admin: psycopg.Connection, organization_id: UUID, service_id: UUID) -> UUID:
    return insert_id(
        admin,
        "insert into service_environments (organization_id, service_id, name) "
        "values (%s, %s, 'env-' || gen_random_uuid()) returning id",
        [organization_id, service_id],
    )


def add_place(admin: psycopg.Connection, organization_id: UUID) -> Place:
    service_id = insert_id(
        admin,
        "insert into services (organization_id, name) "
        "values (%s, 'service-' || gen_random_uuid()) returning id",
        [organization_id],
    )
    return Place(organization_id, service_id, add_environment(admin, organization_id, service_id))


@pytest.fixture
def telemetry(orgs) -> Iterator[Telemetry]:
    with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
        place = add_place(admin, orgs.a)
        other_environment = place._replace(
            environment_id=add_environment(admin, orgs.a, place.service_id)
        )
        elsewhere = [other_environment, add_place(admin, orgs.a), add_place(admin, orgs.b)]
        yield Telemetry(admin, place, elsewhere)
        for table in (
            "audit_events",
            "investigation_reports",
            "hypothesis_reviews",
            "hypothesis_evidence",
            "investigation_hypotheses",
            "investigation_evidence",
            "investigation_steps",
            "llm_calls",
            "jobs",
            "investigations",
            "incidents",
            "application_logs",
            "metric_samples",
            "deployment_events",
            "service_dependencies",
            "service_environments",
        ):
            admin.execute(
                f"delete from {table} where organization_id = any(%s)",  # noqa: S608
                [list(orgs)],
            )
