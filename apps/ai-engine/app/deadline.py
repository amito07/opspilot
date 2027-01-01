import asyncio
from collections.abc import Coroutine
from typing import Any

from psycopg import AsyncConnection

from app.tenant import shut_down_socket

_cleanups: set[asyncio.Task[None]] = set()


class TimeLimitReached(Exception):
    pass


async def within[T](
    seconds: float, work: Coroutine[Any, Any, T], connection: AsyncConnection[Any] | None = None
) -> T:
    """Return the result of the work. On any failure, also close the connection it used.

    This is on time even if the work hangs. `asyncio.timeout` would wait until the work has reacted
    to its cancellation, which takes a query on a silent connection many seconds.
    """
    task = asyncio.create_task(work)
    succeeded = False
    try:
        await asyncio.wait({task}, timeout=seconds)
        if not task.done():
            raise TimeLimitReached
        if task.cancelled():
            # Passed on, this would look like a cancellation of the worker itself.
            raise RuntimeError("The work was cancelled from inside")
        error = task.exception()
        if error is not None and not isinstance(error, (Exception, KeyboardInterrupt, SystemExit)):
            # Passed on, this would end the worker.
            raise RuntimeError("The work ended with an unusual error")
        result = task.result()
        succeeded = True
        return result
    finally:
        if not succeeded:
            cleanup = asyncio.create_task(_clean_up(task, connection))
            _cleanups.add(cleanup)
            cleanup.add_done_callback(_cleanups.discard)


async def _clean_up(task: asyncio.Task[Any], connection: AsyncConnection[Any] | None) -> None:
    if not task.done():
        task.cancel()
        if connection:
            shut_down_socket(connection)  # ends a query that waits for an answer
    # Also collects the error. Otherwise asyncio would log it, with its text.
    await asyncio.gather(task, return_exceptions=True)
    if connection:
        await connection.close()
