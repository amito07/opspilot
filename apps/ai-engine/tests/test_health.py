import asyncio
import os
import socket
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from app import main as main_module
from app.config import load_settings
from app.main import create_app

GOOD_URL = os.environ.get(
    "DATABASE_URL", "postgresql://opspilot:opspilot_dev@127.0.0.1:5435/opspilot_test"
)
PARTS = urlsplit(GOOD_URL)


def url_with(password: str | None = None, host: str | None = None, port: int | None = None) -> str:
    address = f"{host or PARTS.hostname}:{port or PARTS.port}"
    netloc = f"{PARTS.username}:{password or PARTS.password}@{address}"
    return PARTS._replace(netloc=netloc).geturl()


def client_for(url: str) -> TestClient:
    app = create_app(load_settings({"DATABASE_URL": url}))
    # The same event loop main() uses; async psycopg needs it on Windows.
    return TestClient(app, backend_options={"loop_factory": asyncio.SelectorEventLoop})


@pytest.fixture
def good_client() -> TestClient:
    return client_for(GOOD_URL)


@pytest.fixture
def silent_port() -> Iterator[int]:
    """A server that accepts connections but never replies."""
    with socket.create_server(("127.0.0.1", 0)) as server:
        yield server.getsockname()[1]


def read_exactly(connection: socket.socket, size: int) -> bytes:
    data = b""
    while len(data) < size:
        chunk = connection.recv(size - len(data))
        if not chunk:
            raise ConnectionError
        data += chunk
    return data


def log_in_then_hang(connection: socket.socket) -> None:
    """Play the Postgres login exchange, then never answer a query."""
    try:
        while True:
            length = int.from_bytes(read_exactly(connection, 4))
            code = int.from_bytes(read_exactly(connection, length - 4)[:4])
            if code not in (80877103, 80877104):  # requests for TLS or GSS encryption
                break
            connection.sendall(b"N")
        encoding = b"client_encoding\0UTF8\0"
        connection.sendall(b"R" + (8).to_bytes(4) + (0).to_bytes(4))
        connection.sendall(b"S" + (len(encoding) + 4).to_bytes(4) + encoding)
        connection.sendall(b"Z" + (5).to_bytes(4) + b"I")
        while connection.recv(1024):
            pass
    except OSError:
        pass


@pytest.fixture
def hanging_client() -> Iterator[TestClient]:
    connections: list[socket.socket] = []

    def accept(server: socket.socket) -> None:
        while True:
            try:
                connection, _ = server.accept()
            except OSError:
                return
            connections.append(connection)
            threading.Thread(target=log_in_then_hang, args=(connection,), daemon=True).start()

    with socket.create_server(("127.0.0.1", 0), backlog=128) as server:
        threading.Thread(target=accept, args=(server,), daemon=True).start()
        with client_for(url_with(port=server.getsockname()[1])) as client:
            yield client
            server.close()
            for connection in connections:
                connection.close()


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


def test_answers_within_3_seconds_when_the_host_lookup_is_slow(monkeypatch):
    lookup = socket.getaddrinfo

    def slow_lookup(host, *args, **kwargs):
        if host == "slow.invalid":
            time.sleep(4)
            raise socket.gaierror("not found")
        return lookup(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", slow_lookup)
    with client_for(url_with(host="slow.invalid")) as client:
        started = time.monotonic()
        assert client.get("/ready").status_code == 503
        assert time.monotonic() - started < 3


def test_stays_healthy_while_many_checks_wait_on_a_hung_database(hanging_client):
    def timed_ready(_: int) -> tuple[int, float]:
        started = time.monotonic()
        return hanging_client.get("/ready").status_code, time.monotonic() - started

    with ThreadPoolExecutor(45) as pool:
        checks = [pool.submit(timed_ready, number) for number in range(45)]
        time.sleep(1)
        started = time.monotonic()
        assert hanging_client.get("/health").status_code == 200
        assert time.monotonic() - started < 1
        for check in checks:
            status, seconds = check.result(timeout=10)
            assert status == 503
            assert seconds < 4  # 45 at once in one process; a single check stays under 3


def test_answers_within_3_seconds_when_a_query_hangs(hanging_client):
    started = time.monotonic()
    assert hanging_client.get("/ready").status_code == 503
    assert time.monotonic() - started < 3


def test_not_ready_when_the_host_name_is_malformed(good_client):
    assert client_for(url_with(host="bad..name")).get("/ready").status_code == 503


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
