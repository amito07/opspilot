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
