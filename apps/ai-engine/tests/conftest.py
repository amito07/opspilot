import asyncio
import secrets
from collections.abc import AsyncIterator, Iterator
from typing import NamedTuple
from uuid import UUID

import psycopg
import pytest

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
