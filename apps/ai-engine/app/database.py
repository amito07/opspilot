import asyncio
import logging

import psycopg

logger = logging.getLogger(__name__)

# Covers the host lookup, the connection and the query together.
CHECK_TIMEOUT_SECONDS = 2.5

_running_checks: set[asyncio.Task[str | None]] = set()


async def is_reachable(database_url: str) -> bool:
    """Report within CHECK_TIMEOUT_SECONDS whether the database answers a query."""
    check = asyncio.create_task(_find_problem(database_url))
    _running_checks.add(check)
    check.add_done_callback(_running_checks.discard)

    done, _ = await asyncio.wait({check}, timeout=CHECK_TIMEOUT_SECONDS)
    if done:
        problem = check.result()
    else:
        # Not awaited: psycopg can take several more seconds to close a hung connection.
        check.cancel()
        problem = "timeout"

    if problem:
        logger.warning("Database not reachable: %s", problem)
    return problem is None


async def _find_problem(database_url: str) -> str | None:
    """Return a loggable reason. Messages are left out as they can contain connection details."""
    try:
        connection = await psycopg.AsyncConnection.connect(database_url, autocommit=True)
        try:
            await connection.execute("select 1")
        finally:
            await connection.close()
    except (psycopg.Error, OSError, UnicodeError) as error:
        return type(error).__name__
    return None
