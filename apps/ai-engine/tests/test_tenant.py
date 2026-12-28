import asyncio
from uuid import uuid4

import psycopg
import pytest
from psycopg.pq import TransactionStatus

from app.tenant import tenant_transaction

pytestmark = pytest.mark.anyio


async def service_names(connection: psycopg.AsyncConnection) -> list[str]:
    cursor = await connection.execute("select name from services order by name")
    return [name for (name,) in await cursor.fetchall()]


async def test_sees_only_the_given_organization(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        assert await service_names(worker) == ["a-service"]
    async with tenant_transaction(worker, orgs.b):
        assert await service_names(worker) == ["b-service"]


async def test_nothing_is_left_after_success_or_error(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        pass
    assert await service_names(worker) == []
    with pytest.raises(RuntimeError):
        async with tenant_transaction(worker, orgs.a):
            raise RuntimeError
    assert await service_names(worker) == []


@pytest.mark.parametrize("value", [None, "", "not-a-uuid", str(uuid4()), 1, uuid4().bytes])
async def test_refuses_an_invalid_organization(worker, value):
    await worker.close()  # any query would now fail with a different error
    with pytest.raises(TypeError) as error:
        async with tenant_transaction(worker, value):
            pass
    assert str(error.value) == "organization_id must be a UUID"


async def test_refuses_to_start_inside_another_transaction(worker, orgs):
    async with tenant_transaction(worker, orgs.a):
        with pytest.raises(RuntimeError, match="already in a transaction"):
            async with tenant_transaction(worker, orgs.b):
                pass


async def test_refuses_to_start_in_a_failed_transaction(worker, orgs):
    await worker.execute("begin")
    with pytest.raises(psycopg.errors.DivisionByZero):
        await worker.execute("select 1/0")
    with pytest.raises(RuntimeError, match="already in a transaction"):
        async with tenant_transaction(worker, orgs.a):
            pass


async def marker(connection: psycopg.AsyncConnection) -> str | None:
    cursor = await connection.execute("select current_setting('app.test_marker', true)")
    row = await cursor.fetchone()
    assert row
    return row[0]


@pytest.mark.parametrize(("fails", "kept"), [(False, "written"), (True, "")])
async def test_commits_or_rolls_back_without_autocommit(worker, orgs, fails, kept):
    await worker.set_autocommit(False)
    try:
        async with tenant_transaction(worker, orgs.a):
            assert await service_names(worker) == ["a-service"]
            # A session setting outlives the transaction only if it is committed.
            await worker.execute("select set_config('app.test_marker', 'written', false)")
            if fails:
                raise RuntimeError
    except RuntimeError:
        assert fails
    assert worker.info.transaction_status == TransactionStatus.IDLE
    assert await marker(worker) == kept
    assert await service_names(worker) == []


@pytest.mark.parametrize("waiting_on", ["query", "other work"])
async def test_nothing_is_left_after_cancellation(worker, orgs, waiting_on):
    inside = asyncio.Event()

    async def work() -> None:
        async with tenant_transaction(worker, orgs.a):
            inside.set()
            if waiting_on == "query":
                await worker.execute("select pg_sleep(30)")
            else:
                await asyncio.sleep(30)

    task = asyncio.create_task(work())
    await inside.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert worker.info.transaction_status == TransactionStatus.IDLE
    assert await service_names(worker) == []


async def test_worker_cannot_write_services(worker, orgs):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        async with tenant_transaction(worker, orgs.a):
            await worker.execute("update services set name = 'changed'")
