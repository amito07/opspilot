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
from app.deadline import TimeLimitReached, within
from app.investigation import InvestigationFailed, fail_investigation, investigate
from app.job import MAX_ATTEMPTS, Job, LeaseLost, claim_job
from app.lease import hold_lease
from app.llm import LlmProvider

logger = logging.getLogger(__name__)

type Connection = AsyncConnection[Any]


class Worker:
    """Runs queued investigations one after another, until it is stopped."""

    def __init__(
        self,
        settings: Settings,
        provider: LlmProvider,
        *,
        investigation_seconds: float = 8 * 60,
        # For connecting, claiming a job and saving a failure. Longer than the limits of the server
        # and psycopg, because those do not notice a connection that has gone silent.
        database_seconds: float = 15,
        # How often a lease is renewed. A cancelled investigation is noticed at the same time.
        renew_seconds: float = 10,
        idle_seconds: float = 1,
        error_seconds: float = 2,
    ) -> None:
        self._database_url = settings.database_url
        self._provider = provider
        self._investigation_seconds = investigation_seconds
        self._database_seconds = database_seconds
        self._renew_seconds = renew_seconds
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
                        await self._process(job)
                    else:
                        await self._pause(self._idle_seconds)
                except Exception as error:
                    log_error(error)
                    await self._pause(self._error_seconds)
        finally:
            if self._connection:
                await self._connection.close()

    async def _process(self, job: Job) -> None:
        started = time.monotonic()
        investigation_id = str(job.investigation_id)
        _log("investigation_started", investigationId=investigation_id, status="running")
        status: str | None = None
        error_code: str | None = None
        try:
            status, error_code = await self._attempt(job)
            if error_code:
                status, error_code = await self._save_failure(job, error_code)
        except LeaseLost:
            # Whoever has the job now, or cancelled it, has said how it goes on.
            _log("lease_lost", investigationId=investigation_id)
            return
        _log(
            "investigation_finished",
            investigationId=investigation_id,
            status=status,  # null when the failure could not be saved
            errorCode=error_code,
            durationMs=round((time.monotonic() - started) * 1000),
        )

    async def _attempt(self, job: Job) -> tuple[str | None, str | None]:
        """Investigate. Return how it ended, or the code of the failure."""
        if job.attempt > MAX_ATTEMPTS:  # the last one ended without a word
            return None, "worker_lost"
        work = self._use_connection(
            self._investigation_seconds,
            lambda connection: investigate(connection, job, self._provider),
        )
        try:
            renew_seconds = self._renew_seconds
            return await hold_lease(job, self._connect, work, renew_seconds=renew_seconds), None
        except LeaseLost:
            raise
        except InvestigationFailed as failure:
            return None, failure.code
        except TimeLimitReached:
            return None, "timeout"
        except Exception as error:
            log_error(error, job.investigation_id)
            return None, "internal_error"

    async def _save_failure(self, job: Job, error_code: str) -> tuple[str | None, str | None]:
        """Return the status and error code that the investigation has now."""
        try:
            return await self._use_connection(
                self._database_seconds,
                lambda connection: fail_investigation(connection, job, error_code),
            )
        except LeaseLost:
            raise
        except Exception as error:
            log_error(error, job.investigation_id)
            return None, error_code

    async def _claim_job(self, connection: Connection) -> Job | None:
        if self.is_stopping:  # while connecting, which can take seconds
            return None
        return await claim_job(connection)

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
            connection = await within(self._database_seconds, self._connect())
        # Kept only after success, so what follows a failure never meets a broken connection.
        result = await within(seconds, work(connection), connection)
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


def _log(event: str, **fields: object) -> None:
    logger.info(json.dumps({"event": event, **fields}))


def log_error(error: BaseException, investigation_id: UUID | None = None) -> None:
    """Log only the type of an error, because its text can hold telemetry or connection details."""
    fields = {"investigationId": str(investigation_id)} if investigation_id else {}
    _log("worker_error", **fields, errorType=type(error).__name__)
