from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
from uuid import UUID

from psycopg import AsyncConnection
from psycopg.pq import TransactionStatus


@asynccontextmanager
async def tenant_transaction(
    connection: AsyncConnection[Any], organization_id: UUID
) -> AsyncIterator[None]:
    """Run the block in a transaction that can only see one organization's rows."""
    if not isinstance(organization_id, UUID):
        raise TypeError("organization_id must be a UUID")
    # Inside a transaction psycopg would use a savepoint, and the organization would outlive it.
    if connection.info.transaction_status != TransactionStatus.IDLE:
        raise RuntimeError("Connection is already in a transaction")
    async with connection.transaction():
        await connection.execute(
            "select set_config('app.org_id', %s, true)", [str(organization_id)]
        )
        yield
