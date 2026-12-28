import asyncio
from uuid import uuid4

import psycopg
import pytest
from conftest import ADMIN_URL
from psycopg.pq import TransactionStatus

from app import tenant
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


async def test_two_tasks_cannot_both_start_on_one_connection(worker, orgs):
    async def names_in(organization_id):
        async with tenant_transaction(worker, organization_id):
            return await service_names(worker)

    async with worker.lock:  # as if other queries were waiting their turn
        first = asyncio.create_task(names_in(orgs.a))
        second = asyncio.create_task(names_in(orgs.b))
        await asyncio.sleep(0)  # both have now looked at the connection
    results = await asyncio.gather(first, second, return_exceptions=True)
    assert results[0] == ["a-service"]
    assert isinstance(results[1], RuntimeError)


async def test_refuses_to_become_a_savepoint_of_another_transaction(worker, orgs):
    finished = asyncio.Event()

    async def other_transaction() -> list[str]:
        async with worker.transaction():
            await finished.wait()
            return await service_names(worker)

    async def use_tenant() -> None:
        async with tenant_transaction(worker, orgs.a):
            pass

    async with worker.lock:
        other = asyncio.create_task(other_transaction())
        ours = asyncio.create_task(use_tenant())
        await asyncio.sleep(0)
    with pytest.raises(RuntimeError, match="already in a transaction"):
        await ours
    finished.set()
    assert await other == []  # still usable, and without an organization


@pytest.mark.parametrize("cancellations", [1, 2])
@pytest.mark.parametrize("block_fails", [False, True])
async def test_closes_the_connection_when_cancelled_while_leaving(
    worker, orgs, block_fails, cancellations
):
    leaving = asyncio.Event()
    queries: list[asyncio.Task[object]] = []

    async def work() -> None:
        async with tenant_transaction(worker, orgs.a):
            queries.append(asyncio.create_task(worker.execute("select pg_sleep(30)")))
            await asyncio.sleep(0)  # the query now holds the connection
            leaving.set()
            if block_fails:
                raise ValueError

    task = asyncio.create_task(work())
    try:
        await leaving.wait()
        for _ in range(cancellations):
            task.cancel()
            await asyncio.sleep(0)
        done, _ = await asyncio.wait({task}, timeout=10)
        assert done
        assert task.cancelled()
        assert worker.closed
        with pytest.raises(psycopg.errors.QueryCanceled):
            await queries[0]
    finally:
        queries[0].cancel()
        await asyncio.wait(queries)


async def test_gives_up_on_a_connection_that_is_never_released(worker, orgs, monkeypatch):
    monkeypatch.setattr(tenant, "CLEANUP_TIMEOUT_SECONDS", 0.1)
    held = asyncio.Event()
    release = asyncio.Event()
    holders: list[asyncio.Task[None]] = []

    async def hold_connection() -> None:
        async with worker.lock:
            held.set()
            await release.wait()

    async def work() -> None:
        async with tenant_transaction(worker, orgs.a):
            holders.append(asyncio.create_task(hold_connection()))
            await held.wait()

    task = asyncio.create_task(work())
    try:
        await held.wait()
        await asyncio.sleep(0)  # the block is now waiting to leave
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=5)
        assert done
        assert task.cancelled()
        release.set()
        await holders[0]
        with pytest.raises(psycopg.OperationalError):
            await service_names(worker)
    finally:
        release.set()
        await asyncio.wait({task, *holders})
        await worker.close()


async def test_closes_the_connection_when_leaving_out_of_order(worker, orgs):
    entered = asyncio.Event()
    finished = asyncio.Event()

    async def nested_transaction() -> None:
        async with worker.transaction():
            entered.set()
            await finished.wait()

    with pytest.raises(psycopg.transaction.OutOfOrderTransactionNesting):
        async with tenant_transaction(worker, orgs.a):
            nested = asyncio.create_task(nested_transaction())
            await entered.wait()
    closed = worker.closed
    finished.set()
    await asyncio.wait({nested})
    assert closed


async def test_reports_that_a_failed_query_discarded_the_work(worker, orgs):
    with pytest.raises(RuntimeError, match="not committed"):
        async with tenant_transaction(worker, orgs.a):
            await worker.execute("select set_config('app.test_marker', 'written', false)")
            with pytest.raises(psycopg.errors.DivisionByZero):
                await worker.execute("select 1/0")
    assert worker.info.transaction_status == TransactionStatus.IDLE
    assert await marker(worker) == ""


class FalsyError(Exception):
    def __bool__(self) -> bool:
        return False


async def test_rolls_back_on_an_exception_that_is_falsy(worker, orgs):
    with pytest.raises(FalsyError):
        async with tenant_transaction(worker, orgs.a):
            await worker.execute("select set_config('app.test_marker', 'written', false)")
            raise FalsyError
    assert await marker(worker) == ""


@pytest.mark.parametrize("lost_by", ["the server", "close"])
async def test_reports_that_a_lost_connection_discarded_the_work(worker, orgs, lost_by):
    with pytest.raises(RuntimeError, match="not committed"):
        async with tenant_transaction(worker, orgs.a):
            if lost_by == "close":
                await worker.close()
            else:
                with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
                    pid = worker.info.backend_pid
                    admin.execute("select pg_terminate_backend(%s, 5000)", [pid])
            with pytest.raises(psycopg.OperationalError):
                await worker.execute("select 1")
    assert worker.closed


@pytest.mark.parametrize(
    ("query", "outcome"), [("select 1", None), ("select 1/0", psycopg.errors.DivisionByZero)]
)
async def test_reports_that_a_query_was_still_running(worker, orgs, query, outcome):
    queries: list[asyncio.Task[object]] = []
    with pytest.raises(RuntimeError, match="not committed"):
        async with tenant_transaction(worker, orgs.a):
            queries.append(asyncio.create_task(worker.execute(query)))
            await asyncio.sleep(0)  # sent, and its result not read yet
    assert worker.info.transaction_status == TransactionStatus.IDLE
    [result] = await asyncio.gather(*queries, return_exceptions=True)
    assert isinstance(result, outcome or psycopg.AsyncCursor)
