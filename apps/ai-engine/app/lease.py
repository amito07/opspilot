import asyncio
import time
from collections.abc import Callable, Coroutine
from contextlib import suppress
from typing import Any

from psycopg import AsyncConnection

from app.deadline import within
from app.job import Job, LeaseLost, renew_lease

type Connect = Callable[[], Coroutine[Any, Any, AsyncConnection[Any]]]


async def hold_lease[T](
    job: Job,
    connect: Connect,
    work: Coroutine[Any, Any, T],
    *,
    renew_seconds: float = 10,
    # Before the lease of 60 seconds has run out, so that two workers never do the same job.
    give_up_seconds: float = 45,
    retry_seconds: float = 1,
    answer_seconds: float = 8,
) -> T:
    """Return the result of the work, and renew the lease as long as it takes.

    Renewing has a connection of its own, because the work can be in the middle of a query. Without
    the lease, the work is ended and LeaseLost raised.
    """
    working = asyncio.create_task(work)
    renewing = asyncio.create_task(
        _renew(job, connect, renew_seconds, give_up_seconds, retry_seconds, answer_seconds)
    )
    try:
        await asyncio.wait({working, renewing}, return_when=asyncio.FIRST_COMPLETED)
        if not working.done():
            raise LeaseLost
        return working.result()
    finally:
        for task in (working, renewing):
            await _end(task)


async def _end(task: asyncio.Task[Any]) -> None:
    task.cancel()
    # Also collects the error. Otherwise asyncio would log it, with its text.
    await asyncio.wait({task})
    if not task.cancelled():
        task.exception()


async def _renew(
    job: Job,
    connect: Connect,
    renew_seconds: float,
    give_up_seconds: float,
    retry_seconds: float,
    answer_seconds: float,
) -> None:
    """Return once the lease is lost, or might be soon."""
    connection: AsyncConnection[Any] | None = None
    deadline = time.monotonic() + give_up_seconds
    pause = renew_seconds
    try:
        while True:
            await asyncio.sleep(max(0, min(pause, deadline - time.monotonic())))
            asked_at = time.monotonic()
            if asked_at >= deadline:
                return
            try:
                if connection is None:
                    connection = await within(min(answer_seconds, deadline - asked_at), connect())
                seconds = max(0, min(answer_seconds, deadline - time.monotonic()))
                if not await within(seconds, renew_lease(connection, job), connection):
                    return
            except Exception:
                # `within` has closed it. The next try gets a new one.
                connection = None
                pause = retry_seconds
            else:
                deadline = asked_at + give_up_seconds
                pause = renew_seconds
    finally:
        if connection:
            await _close(connection)


async def _close(connection: AsyncConnection[Any]) -> None:
    with suppress(Exception):
        await connection.close()
