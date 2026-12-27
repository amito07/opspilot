import os
import sys

import uvicorn
from fastapi import FastAPI, Response, status

from app.config import Settings, load_settings
from app.database import is_reachable

PORT = 8000


def create_app(settings: Settings) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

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
    uvicorn.run(
        create_app(settings),
        # Containers only publish this port on the host's loopback address.
        host="0.0.0.0",  # noqa: S104
        port=PORT,
        # Async psycopg does not support the default event loop on Windows.
        loop="asyncio:SelectorEventLoop",
    )


if __name__ == "__main__":
    main()
