from dataclasses import dataclass
from typing import Any
from uuid import UUID

from psycopg import AsyncConnection

from app.tenant import tenant_transaction

# After this many attempts, an investigation fails. Failures and lost workers count alike.
MAX_ATTEMPTS = 3

# The same length as in app.claim_job(). It starts again with each renewal.
_LEASE = "60 seconds"


@dataclass(frozen=True)
class Job:
    """An investigation that this worker has claimed."""

    organization_id: UUID
    investigation_id: UUID
    lease_token: UUID
    attempt: int  # from 1


class LeaseLost(Exception):
    """The job belongs to another worker by now, or a person cancelled it. Nothing was changed."""


async def claim_job(connection: AsyncConnection[Any]) -> Job | None:
    cursor = await connection.execute(
        "select organization_id, investigation_id, lease_token, attempt from app.claim_job()"
    )
    row = await cursor.fetchone()
    return Job(*row) if row else None


async def renew_lease(connection: AsyncConnection[Any], job: Job) -> bool:
    """Keep the job for another minute. Return False if it is no longer this worker's."""
    async with tenant_transaction(connection, job.organization_id):
        cursor = await connection.execute(
            "update jobs set lease_expires_at = clock_timestamp() + %s::interval "
            "where organization_id = %s and investigation_id = %s and lease_token = %s",
            [_LEASE, job.organization_id, job.investigation_id, job.lease_token],
        )
    return cursor.rowcount == 1


async def lock_job(connection: AsyncConnection[Any], job: Job) -> None:
    """Lock the investigation and its job until the transaction ends. Every write starts with this.

    The investigation comes first, as everywhere, so that two transactions never block each other.
    """
    where = "where organization_id = %s and "
    await connection.execute(
        f"select from investigations {where} id = %s for update",
        [job.organization_id, job.investigation_id],
    )
    cursor = await connection.execute(
        f"select from jobs {where} investigation_id = %s and lease_token = %s for update",
        [job.organization_id, job.investigation_id, job.lease_token],
    )
    if cursor.rowcount != 1:
        raise LeaseLost


async def lock_unfinished(
    connection: AsyncConnection[Any], job: Job
) -> tuple[str, str | None] | None:
    """Lock the job like `lock_job`. If the investigation has ended, return its status and code.

    A result can be saved although its COMMIT seemed to fail. Such an investigation stays as it is.
    """
    cursor = await connection.execute(
        "select status, error_code from investigations "
        "where organization_id = %s and id = %s for update",
        [job.organization_id, job.investigation_id],
    )
    row = await cursor.fetchone()
    if row and row[0] not in ("queued", "running"):
        return row[0], row[1]
    await lock_job(connection, job)
    return None


async def retry_later(
    connection: AsyncConnection[Any], job: Job, error_code: str, delay_seconds: float
) -> tuple[str, str | None]:
    """Queue the job again after a failure. Return the status and code of the investigation now."""
    return await _queue_again(connection, job, job.attempt, error_code, delay_seconds)


async def give_back(connection: AsyncConnection[Any], job: Job) -> tuple[str, str | None]:
    """Queue the job again as if it had not been claimed. Return what `retry_later` does."""
    return await _queue_again(connection, job, job.attempt - 1, None, 0)


async def _queue_again(
    connection: AsyncConnection[Any],
    job: Job,
    attempts: int,
    error_code: str | None,
    delay_seconds: float,
) -> tuple[str, str | None]:
    async with tenant_transaction(connection, job.organization_id):
        if end := await lock_unfinished(connection, job):
            return end
        await connection.execute(
            "update investigations set status = 'queued', error_code = %s "
            "where organization_id = %s and id = %s",
            [error_code, job.organization_id, job.investigation_id],
        )
        await connection.execute(
            "update jobs set status = 'queued', attempts = %s, lease_token = null, "
            "lease_expires_at = null, run_after = clock_timestamp() + make_interval(secs => %s) "
            "where organization_id = %s and investigation_id = %s",
            [attempts, delay_seconds, job.organization_id, job.investigation_id],
        )
    return "queued", error_code
