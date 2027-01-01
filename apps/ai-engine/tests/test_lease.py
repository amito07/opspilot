import asyncio
import time
from uuid import uuid4

import psycopg
import pytest

from app import deadline as deadline_module
from app import lease as lease_module
from app.job import Job, LeaseLost
from app.lease import hold_lease

pytestmark = pytest.mark.anyio

JOB = Job(uuid4(), uuid4(), uuid4(), 1)


class Renewals:
    """Stands in for the database. Each renewal does the next thing in the list."""

    def __init__(self, *results: bool | Exception | None) -> None:
        self.results = list(results)
        self.count = 0
        self.connections = 0

    async def connect(self) -> object:
        self.connections += 1
        return Connection()

    async def renew(self, _connection: object, job: Job) -> bool:
        assert job == JOB
        self.count += 1
        result = self.results.pop(0) if len(self.results) > 1 else self.results[0]
        if result is None:  # the database is silent
            await asyncio.Event().wait()
        if isinstance(result, Exception):
            raise result
        return bool(result)


class Connection:
    async def close(self) -> None:
        pass


async def hold(monkeypatch, renewals: Renewals, seconds: float, give_up: float = 5) -> str:
    monkeypatch.setattr(lease_module, "renew_lease", renewals.renew)
    monkeypatch.setattr(deadline_module, "shut_down_socket", lambda _: None)

    async def work() -> str:
        await asyncio.sleep(seconds)
        return "done"

    return await hold_lease(
        JOB,
        renewals.connect,  # type: ignore[arg-type]
        work(),
        renew_seconds=0.05,
        give_up_seconds=give_up,
        retry_seconds=0.02,
        answer_seconds=0.1,
    )


async def test_renews_while_the_work_runs(monkeypatch):
    renewals = Renewals(True)
    assert await hold(monkeypatch, renewals, 0.4) == "done"
    assert 3 <= renewals.count <= 8
    assert renewals.connections == 1


async def test_opens_no_connection_for_short_work(monkeypatch):
    renewals = Renewals(True)
    assert await hold(monkeypatch, renewals, 0) == "done"
    assert renewals.connections == 0


async def test_ends_the_work_when_the_job_is_no_longer_its_own(monkeypatch):
    started = time.monotonic()
    with pytest.raises(LeaseLost):
        await hold(monkeypatch, Renewals(True, False), 30)
    assert time.monotonic() - started < 2


async def test_goes_on_after_a_failed_renewal(monkeypatch):
    renewals = Renewals(psycopg.OperationalError("gone"), None, True)
    assert await hold(monkeypatch, renewals, 0.6) == "done"
    assert renewals.connections == 3  # a new one after each failure


@pytest.mark.parametrize("failure", [None, psycopg.OperationalError("gone")])
async def test_gives_up_before_somebody_else_can_take_over(monkeypatch, failure):
    started = time.monotonic()
    with pytest.raises(LeaseLost):
        await hold(monkeypatch, Renewals(failure), 30, give_up=0.5)
    assert 0.4 < time.monotonic() - started < 2


async def test_passes_on_the_error_of_the_work(monkeypatch):
    monkeypatch.setattr(lease_module, "renew_lease", Renewals(True).renew)

    async def work() -> None:
        raise ValueError("wrong")

    with pytest.raises(ValueError, match="wrong"):
        await hold_lease(JOB, Renewals(True).connect, work())  # type: ignore[arg-type]
