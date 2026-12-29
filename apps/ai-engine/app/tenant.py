import asyncio
import logging
import socket
from collections.abc import AsyncIterator, Coroutine
from contextlib import asynccontextmanager
from typing import Any
from uuid import UUID
from weakref import WeakSet

import psycopg
from psycopg import AsyncConnection
from psycopg.pq import TransactionStatus

logger = logging.getLogger(__name__)

# For each of the two waits made when discarding a connection.
CLEANUP_TIMEOUT_SECONDS = 2.5

_busy: WeakSet[AsyncConnection[Any]] = WeakSet()


@asynccontextmanager
async def tenant_transaction(
    connection: AsyncConnection[Any], organization_id: UUID
) -> AsyncIterator[None]:
    """Run the block in a transaction that can only see one organization's rows.

    Await every query before leaving the block, and do not share the connection between tasks.
    Do not use it inside `connection.pipeline()`, which sends queries later: the transaction status
    checked here would be out of date, so the block fails and is rolled back.
    Afterwards, discard the connection if it is closed: it is closed, or made unusable, when the
    transaction could not be ended.
    """
    if not isinstance(organization_id, UUID):
        raise TypeError("organization_id must be a UUID")
    # psycopg only takes its lock later, so claim the connection with no await after the check.
    if connection in _busy or _status(connection) != TransactionStatus.IDLE:
        raise RuntimeError("Connection is already in a transaction")
    _busy.add(connection)
    started = False
    try:
        async with connection.transaction() as transaction:
            # A savepoint would let the organization outlive the block.
            if transaction.savepoint_name:
                raise RuntimeError("Connection is already in a transaction")
            started = True
            try:
                await connection.execute(
                    "select set_config('app.org_id', %s, true)", [str(organization_id)]
                )
                yield
                # After a failed or unfinished query, or a lost connection, psycopg can leave
                # the block without an error although nothing was committed.
                if _status(connection) != TransactionStatus.INTRANS:
                    raise RuntimeError(
                        "Transaction not committed: a query failed or was still running, "
                        "or the connection was lost"
                    )
            except BaseException:
                # psycopg would commit if the exception is falsy.
                transaction.force_rollback = True
                raise
    finally:
        try:
            # psycopg skips COMMIT and ROLLBACK if leaving is cancelled or out of order.
            if started and not connection.closed and _status(connection) != TransactionStatus.IDLE:
                await _finish_despite_cancellation(_discard(connection))
        finally:
            _busy.discard(connection)


def _status(connection: AsyncConnection[Any]) -> TransactionStatus:
    # Read through a call: mypy would otherwise assume the status cannot change.
    return connection.info.transaction_status


async def _finish_despite_cancellation(cleanup_coroutine: Coroutine[Any, Any, None]) -> None:
    """Run the cleanup to its end, then pass on any cancellation received meanwhile."""
    cleanup = asyncio.create_task(cleanup_coroutine)
    cancellation = None
    while not cleanup.done():
        try:
            await asyncio.wait({cleanup})
        except asyncio.CancelledError as error:
            cancellation = error
    if cancellation:
        raise cancellation
    cleanup.result()


async def _discard(connection: AsyncConnection[Any]) -> None:
    """Close a connection that may still be running a query, without raising or hanging."""
    try:
        # A running query holds the connection's lock until it ends.
        await connection.cancel_safe(timeout=CLEANUP_TIMEOUT_SECONDS)
    except Exception as error:
        logger.warning("Query not cancelled: %s", type(error).__name__)
    try:
        async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
            # Closing without the lock would break a query still waiting on the socket.
            async with connection.lock:
                await connection.close()
    except TimeoutError:
        logger.warning("Connection not released: shutting down its socket")
        shut_down_socket(connection)


def shut_down_socket(connection: AsyncConnection[Any]) -> None:
    """Stop all further traffic, leaving the descriptor open for whoever is waiting on it."""
    try:
        with socket.fromfd(connection.pgconn.socket, socket.AF_INET, socket.SOCK_STREAM) as copy:
            copy.shutdown(socket.SHUT_RDWR)
    except (psycopg.Error, OSError) as error:
        logger.warning("Socket not shut down: %s", type(error).__name__)
