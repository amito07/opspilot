import logging
import os
import sys

import psycopg
import uvicorn
from fastapi import FastAPI, Response, status

from app.config import Settings, load_settings

logger = logging.getLogger(__name__)

PORT = 8000


def create_app(settings: Settings) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    # A plain function, because async psycopg does not support the default Windows event loop.
    @app.get("/ready")
    def ready(response: Response) -> dict[str, str]:
        try:
            with psycopg.connect(settings.database_url, connect_timeout=2) as connection:
                connection.execute("select 1")
        except psycopg.Error as error:
            # The message is left out because it can contain connection details.
            logger.warning("Database not reachable: %s", type(error).__name__)
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
            return {"status": "not_ready"}
        return {"status": "ready"}

    return app


def main() -> None:
    try:
        settings = load_settings(os.environ)
    except ValueError as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    # Containers only publish this port on the host's loopback address.
    uvicorn.run(create_app(settings), host="0.0.0.0", port=PORT)  # noqa: S104


if __name__ == "__main__":
    main()
