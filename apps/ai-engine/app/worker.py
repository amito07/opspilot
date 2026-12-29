import asyncio
import json
import logging
import time
from collections.abc import Callable, Coroutine
from contextlib import suppress
from typing import Any
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.pq import TransactionStatus

from app.config import Settings
from app.investigation import InvestigationFailed, fail_investigation, investigate
from app.llm import LlmProvider
from app.tenant import shut_down_socket

logger = logging.getLogger(__name__)

type Connection = AsyncConnection[Any]

_cleanups: set[asyncio.Task[None]] = set()


class _TimeLimitReached(Exception):
    pass


class Worker:
    """Runs queued investigations one after another, until it is stopped."""

    def __init__(
        self,
        settings: Settings,
        provider: LlmProvider | None,
        *,
        investigation_seconds: float = 8 * 60,
        # For connecting, claiming a job and saving a failure. Longer than the limits of the server
        # and psycopg, because those do not notice a connection that has gone silent.
        database_seconds: float = 15,
        idle_seconds: float = 1,
        error_seconds: float = 2,
    ) -> None:
        self._database_url = settings.database_url
        self._provider = provider
        self._investigation_seconds = investigation_seconds
        self._database_seconds = database_seconds
        self._idle_seconds = idle_seconds
        self._error_seconds = error_seconds
        self._stopping = asyncio.Event()
        self._connection: Connection | None = None

    @property
    def is_stopping(self) -> bool:
        return self._stopping.is_set()

    def stop(self) -> None:
        """Let the current investigation finish, and take no other."""
        self._stopping.set()

    async def run(self) -> None:
        try:
            while not self.is_stopping:
                try:
                    job = await self._use_connection(self._database_seconds, self._claim_job)
                    if job:
                        await self._process(*job)
                    else:
                        await self._pause(self._idle_seconds)
                except Exception as error:
                    log_error(error)
                    await self._pause(self._error_seconds)
        finally:
            if self._connection:
                await self._connection.close()

    async def _process(self, organization_id: UUID, investigation_id: UUID) -> None:
        started = time.monotonic()
        _log("investigation_started", investigationId=str(investigation_id), status="running")
        status: str | None = None
        error_code: str | None = None
        try:
            status = await self._use_connection(
                self._investigation_seconds,
                lambda connection: investigate(
                    connection, organization_id, investigation_id, self._provider
                ),
            )
        except InvestigationFailed as failure:
            error_code = failure.code
        except _TimeLimitReached:
            error_code = "timeout"
        except Exception as error:
            log_error(error, investigation_id)
            error_code = "internal_error"

        if error_code:
            code = error_code
            try:
                status, error_code = await self._use_connection(
                    self._database_seconds,
                    lambda connection: fail_investigation(
                        connection, organization_id, investigation_id, code
                    ),
                )
            except Exception as error:
                log_error(error, investigation_id)
        _log(
            "investigation_finished",
            investigationId=str(investigation_id),
            status=status,  # null when the failure could not be saved
            errorCode=error_code,
            durationMs=round((time.monotonic() - started) * 1000),
        )

    async def _claim_job(self, connection: Connection) -> tuple[UUID, UUID] | None:
        if self.is_stopping:  # while connecting, which can take seconds
            return None
        cursor = await connection.execute(
            "select organization_id, investigation_id from app.claim_job()"
        )
        row = await cursor.fetchone()
        return (row[0], row[1]) if row else None

    async def _pause(self, seconds: float) -> None:
        with suppress(TimeoutError):
            await asyncio.wait_for(self._stopping.wait(), seconds)

    async def _use_connection[T](
        self, seconds: float, work: Callable[[Connection], Coroutine[Any, Any, T]]
    ) -> T:
        """Run the work on the open connection, or on a new one if that is not usable."""
        connection, self._connection = self._connection, None
        if connection and not _is_usable(connection):
            await connection.close()
            connection = None
        if connection is None:
            connection = await _within(self._database_seconds, self._connect())
        # Kept only after success, so what follows a failure never meets a broken connection.
        result = await _within(seconds, work(connection), connection)
        self._connection = connection
        return result

    async def _connect(self) -> Connection:
        return await AsyncConnection.connect(
            self._database_url,
            autocommit=True,
            connect_timeout=5,
            options="-c statement_timeout=10000",
        )


def _is_usable(connection: Connection) -> bool:
    return not connection.closed and connection.info.transaction_status == TransactionStatus.IDLE


async def _within[T](
    seconds: float, work: Coroutine[Any, Any, T], connection: Connection | None = None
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
            raise _TimeLimitReached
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


async def _clean_up(task: asyncio.Task[Any], connection: Connection | None) -> None:
    if not task.done():
        task.cancel()
        if connection:
            shut_down_socket(connection)  # ends a query that waits for an answer
    # Also collects the error. Otherwise asyncio would log it, with its text.
    await asyncio.gather(task, return_exceptions=True)
    if connection:
        await connection.close()


def _log(event: str, **fields: object) -> None:
    logger.info(json.dumps({"event": event, **fields}))


def log_error(error: BaseException, investigation_id: UUID | None = None) -> None:
    """Log only the type of an error, because its text can hold telemetry or connection details."""
    fields = {"investigationId": str(investigation_id)} if investigation_id else {}
    _log("worker_error", **fields, errorType=type(error).__name__)
