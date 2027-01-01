import asyncio
import secrets
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple
from uuid import UUID

import psycopg
import pytest

from app.evidence import Scope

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
        self.scope = Scope(*place, start=START, end=END)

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
    ) -> UUID:
        self.create_day(at)
        row = self.admin.execute(
            "insert into metric_samples "
            "(organization_id, service_id, environment_id, timestamp, name, type, value, unit) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s) returning id",
            [*(place or self.place), at, name, kind, value, unit],
        ).fetchone()
        assert row
        return row[0]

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
        self.admin.execute(
            "with v as (update investigations set status = 'cancelled' where id = %s) "
            "update jobs set status = 'cancelled', lease_token = null, lease_expires_at = null "
            "where investigation_id = %s",
            [investigation_id, investigation_id],
        )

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
            "hypothesis_evidence",
            "investigation_hypotheses",
            "investigation_evidence",
            "jobs",
            "investigations",
            "incidents",
            "application_logs",
            "metric_samples",
            "service_environments",
        ):
            admin.execute(
                f"delete from {table} where organization_id = any(%s)",  # noqa: S608
                [list(orgs)],
            )
