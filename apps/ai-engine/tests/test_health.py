import os
import socket
import time
from collections.abc import Iterator
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from app import main as main_module
from app.config import load_settings
from app.main import create_app

GOOD_URL = os.environ.get(
    "DATABASE_URL", "postgresql://opspilot:opspilot_dev@127.0.0.1:5434/opspilot"
)
PARTS = urlsplit(GOOD_URL)


def url_with(password: str | None = None, port: int | None = None) -> str:
    netloc = f"{PARTS.username}:{password or PARTS.password}@{PARTS.hostname}:{port or PARTS.port}"
    return PARTS._replace(netloc=netloc).geturl()


def client_for(url: str) -> TestClient:
    return TestClient(create_app(load_settings({"DATABASE_URL": url})))


@pytest.fixture
def good_client() -> TestClient:
    return client_for(GOOD_URL)


@pytest.fixture
def silent_port() -> Iterator[int]:
    """A server that accepts connections but never replies."""
    with socket.create_server(("127.0.0.1", 0)) as server:
        yield server.getsockname()[1]


def test_ready_when_database_is_up(good_client):
    assert good_client.get("/health").json() == {"status": "ok"}
    response = good_client.get("/ready")
    assert (response.status_code, response.json()) == (200, {"status": "ready"})


def test_not_ready_when_database_is_down():
    client = client_for(url_with(port=1))
    assert client.get("/health").status_code == 200
    started = time.monotonic()
    response = client.get("/ready")
    assert (response.status_code, response.json()) == (503, {"status": "not_ready"})
    assert time.monotonic() - started < 3


def test_answers_within_3_seconds_when_database_never_replies(silent_port):
    started = time.monotonic()
    assert client_for(url_with(port=silent_port)).get("/ready").status_code == 503
    assert time.monotonic() - started < 3


def test_password_is_never_revealed(caplog, capfd):
    response = client_for(url_with(password="wrong-secret-123")).get("/ready")
    captured = capfd.readouterr()
    assert response.status_code == 503
    assert "OperationalError" in caplog.text
    assert "wrong-secret-123" not in response.text + caplog.text + captured.out + captured.err


def test_no_other_public_routes(good_client):
    assert good_client.get("/docs").status_code == 404
    assert good_client.get("/openapi.json").status_code == 404


def test_main_reports_a_missing_setting_without_a_traceback(monkeypatch, capsys):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(SystemExit) as error:
        main_module.main()
    assert error.value.code == 1
    assert capsys.readouterr().err == "DATABASE_URL is required\n"
