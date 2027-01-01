import asyncio
import logging
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, Response, status

from app.config import Settings, load_settings
from app.database import is_reachable
from app.llm import create_provider
from app.worker import Worker, log_error

PORT = 8000

# For the current investigation to finish, and then for giving it back. Docker kills the container
# 10 seconds after asking it to stop.
SHUTDOWN_SECONDS = 6.0
GIVE_BACK_SECONDS = 2.0


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def run_worker(_app: FastAPI) -> AsyncIterator[None]:
        worker = Worker(settings, create_provider(settings))
        task = asyncio.create_task(worker.run())
        task.add_done_callback(lambda ended: _check_end(worker, ended))
        yield
        worker.stop()
        _, unfinished = await asyncio.wait({task}, timeout=SHUTDOWN_SECONDS)
        if unfinished:
            worker.abandon()
            _, unfinished = await asyncio.wait({task}, timeout=GIVE_BACK_SECONDS)
        if unfinished:  # its lease runs out
            task.cancel()
            await asyncio.wait({task}, timeout=1)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=run_worker)

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/ready")
    async def ready(response: Response) -> dict[str, str]:
        if await is_reachable(settings.database_url):
            return {"status": "ready"}
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {"status": "not_ready"}

    return app


def main() -> None:
    try:
        settings = load_settings(os.environ)
    except ValueError as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    _print_worker_log()
    uvicorn.run(
        create_app(settings),
        # Containers only publish this port on the host's loopback address.
        host="0.0.0.0",  # noqa: S104
        port=PORT,
        access_log=False,  # only the worker's JSON lines go to stdout
        # Async psycopg does not support the default event loop on Windows.
        loop="asyncio:SelectorEventLoop",
    )


def _check_end(worker: Worker, task: asyncio.Task[None]) -> None:
    """End the process if the worker ended without being stopped: /health would not show it."""
    # Reading the error also keeps asyncio from logging it, with its text.
    error = asyncio.CancelledError() if task.cancelled() else task.exception()
    if not worker.is_stopping:
        log_error(RuntimeError() if error is None else error)
        os._exit(1)


def _print_worker_log() -> None:
    # Uvicorn configures only its own loggers.
    logger = logging.getLogger("app.worker")
    logger.setLevel(logging.INFO)
    logger.addHandler(logging.StreamHandler(sys.stdout))


if __name__ == "__main__":
    main()
