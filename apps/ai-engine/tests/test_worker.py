import asyncio
import json
import logging
import os
import socket
import subprocess
import sys
import time
import urllib.request
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import psycopg
import pytest
from conftest import WORKER_URL
from fastapi.testclient import TestClient

from app import investigation as investigation_module
from app import main as main_module
from app import worker as worker_module
from app.config import Settings, load_settings
from app.llm import FakeProvider, LlmFailed, LlmProvider, Reply
from app.worker import Worker

pytestmark = pytest.mark.anyio

SECRET = "secret-telemetry"
FAKE_MODEL = {"LLM_PROVIDER": "fake", "APP_MODE": "development"}


def settings_for(url: str = WORKER_URL) -> Settings:
    return load_settings({"DATABASE_URL": url, **FAKE_MODEL})


def worker_for(
    provider: LlmProvider,
    url: str = WORKER_URL,
    retry_delays: tuple[float, float] = (0, 0),
    **limits: float,
) -> Worker:
    return Worker(
        settings_for(url),
        provider,
        retry_delays=retry_delays,
        **{"idle_seconds": 0.05, "error_seconds": 0.05, **limits},
    )


@asynccontextmanager
async def running(*workers: Worker) -> AsyncIterator[None]:
    tasks = [asyncio.create_task(worker.run()) for worker in workers]
    try:
        yield
        assert not any(task.done() for task in tasks)  # a worker outlives every error
    finally:
        for worker in workers:
            worker.stop()
        _, unfinished = await asyncio.wait(tasks, timeout=10)
        for task in unfinished:
            task.cancel()
    assert not unfinished


async def wait_until(condition: Callable[[], bool], seconds: float = 15) -> None:
    async with asyncio.timeout(seconds):
        while not condition():
            await asyncio.sleep(0.02)


async def wait_for_status(telemetry, investigation_id: UUID, *expected: str | None) -> None:
    try:
        await wait_until(lambda: telemetry.status(investigation_id)[2] in ("succeeded", "failed"))
    except TimeoutError:
        pass  # the comparison below shows the status
    assert telemetry.status(investigation_id) == expected


COMPLETED = ("completed", None, "succeeded")


class HeldProvider(FakeProvider):
    """Holds the first answer until the test releases it."""

    def __init__(self, answer: str | None = None) -> None:
        self.asked = asyncio.Event()
        self.released = asyncio.Event()
        self.answer = answer
        self.calls = 0

    async def analyze(self, instructions: str, data: str, schema: dict[str, object]) -> Reply[str]:
        self.calls += 1
        if self.calls > 1:
            return await super().analyze(instructions, data, schema)
        self.asked.set()
        await self.released.wait()
        if self.answer:
            return Reply(self.answer, 0, 0)
        return await super().analyze(instructions, data, schema)


class UnusualError(BaseException):
    pass


class FailingProvider(FakeProvider):
    """Fails the first time, or the first few."""

    def __init__(self, error: BaseException, times: int = 1) -> None:
        self.error = error
        self.times = times

    async def analyze(self, instructions: str, data: str, schema: dict[str, object]) -> Reply[str]:
        if self.times:
            self.times -= 1
            raise self.error
        return await super().analyze(instructions, data, schema)


async def test_finishes_a_queued_investigation(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    async with running(worker_for(FakeProvider())):
        await wait_for_status(telemetry, investigation_id, *COMPLETED)
        later = telemetry.start_investigation()  # found although the worker was idle
        await wait_for_status(telemetry, later, *COMPLETED)


@pytest.mark.parametrize(
    "error",
    [
        ValueError(SECRET),
        TimeoutError(SECRET),  # of the provider itself, not the time limit
        asyncio.CancelledError(SECRET),  # must not look like a cancelled worker
        UnusualError(SECRET),
        BaseExceptionGroup(SECRET, [UnusualError(SECRET)]),
    ],
    ids=lambda error: type(error).__name__,
)
async def test_marks_a_failed_investigation_and_takes_the_next_job(telemetry, error):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    async with running(worker_for(FailingProvider(error, times=3))):
        await wait_for_status(telemetry, first, "failed", "internal_error", "failed")
        await wait_for_status(telemetry, second, *COMPLETED)
    assert (telemetry.attempts(first), telemetry.attempts(second)) == (3, 1)


@pytest.mark.parametrize(
    ("code", "attempts"),
    [
        ("llm_unavailable", 3),
        ("llm_error", 3),
        ("invalid_model_output", 3),
        ("llm_model_missing", 1),
        ("timeout", 1),
    ],
)
async def test_names_the_failure_of_the_model_and_takes_the_next_job(telemetry, code, attempts):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    # An answer that cannot be used is asked for once more in the same attempt.
    times = attempts * 2 if code == "invalid_model_output" else attempts
    async with running(worker_for(FailingProvider(LlmFailed(code), times))):
        await wait_for_status(telemetry, first, "failed", code, "failed")
        await wait_for_status(telemetry, second, *COMPLETED)
    assert telemetry.attempts(first) == attempts
    assert ended(telemetry, first) == [{"status": "failed", "errorCode": code}]


def ended(telemetry, investigation_id: UUID) -> list[dict[str, str]]:
    """What the audit log says about the end of an investigation."""
    rows = telemetry.admin.execute(
        "select details from audit_events "
        "where target_id = %s and action = 'investigation.finished' order by id",
        [investigation_id],
    ).fetchall()
    return [details for (details,) in rows]


async def test_tries_again_after_a_failure(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    async with running(worker_for(FailingProvider(LlmFailed("llm_unavailable")))):
        await wait_for_status(telemetry, investigation_id, *COMPLETED)
    assert telemetry.attempts(investigation_id) == 2
    assert len(telemetry.saved("investigation_reports", "id", investigation_id)) == 1
    assert ended(telemetry, investigation_id) == [{"status": "completed"}]


async def test_does_other_work_until_it_tries_again(telemetry):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    provider = FailingProvider(LlmFailed("llm_unavailable"))
    async with running(worker_for(provider, retry_delays=(30, 60))):
        await wait_for_status(telemetry, second, *COMPLETED)
        assert telemetry.status(first) == ("queued", "llm_unavailable", "queued")
        [(wait,)] = telemetry.saved("jobs", "extract(epoch from run_after - now())", first)
        assert 20 < wait <= 30
        telemetry.admin.execute(
            "update jobs set run_after = now() where investigation_id = %s", [first]
        )
        await wait_for_status(telemetry, first, *COMPLETED)


async def test_gives_up_after_the_time_limit(telemetry):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    async with running(worker_for(HeldProvider(), investigation_seconds=0.5)):
        await wait_for_status(telemetry, first, "failed", "timeout", "failed")
        await wait_for_status(telemetry, second, *COMPLETED)


async def test_two_workers_share_the_queue(telemetry):
    telemetry.log("pool empty")
    titles = [f"incident {number}" for number in range(10)]
    investigations = [telemetry.start_investigation(title) for title in titles]
    asked: list[str] = []
    both_busy = asyncio.Event()

    class SharedProvider(FakeProvider):
        async def analyze(
            self, instructions: str, data: str, schema: dict[str, object]
        ) -> Reply[str]:
            asked.append(json.loads(data)["title"])
            if len(asked) == 2:
                both_busy.set()
            await both_busy.wait()  # one worker alone would never get past this
            return await super().analyze(instructions, data, schema)

    provider = SharedProvider()
    async with running(worker_for(provider), worker_for(provider)):
        for investigation_id in investigations:
            await wait_for_status(telemetry, investigation_id, *COMPLETED)
    assert sorted(asked) == titles


def end_worker_connections(telemetry) -> int:
    return len(
        telemetry.admin.execute(
            "select pg_terminate_backend(pid, 5000) from pg_stat_activity "
            "where usename = 'opspilot_worker' and datname = current_database()"
        ).fetchall()
    )


async def test_reconnects_after_losing_the_connection_while_idle(telemetry):
    telemetry.log("pool empty")
    async with running(worker_for(FakeProvider())):
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)
        assert end_worker_connections(telemetry) == 1
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)


@pytest.mark.parametrize("answer", [None, "not json"])
async def test_reconnects_after_losing_the_connection_in_the_middle_of_a_job(telemetry, answer):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    provider = HeldProvider(answer)
    async with running(worker_for(provider)):
        await asyncio.wait_for(provider.asked.wait(), 10)
        assert end_worker_connections(telemetry) == 1
        provider.released.set()
        await wait_for_status(telemetry, investigation_id, *COMPLETED)
    assert telemetry.attempts(investigation_id) == 2


class Proxy:
    """Stands between the worker and the database, and can go silent without closing anything."""

    def __init__(self) -> None:
        self.url = ""
        self.answers = True
        self.delay = 0.0
        self.loses_commit_reply = False
        self.drops_connection = False
        self.accepted = 0
        self.pumps: set[asyncio.Task[None]] = set()
        self.writers: list[asyncio.StreamWriter] = []

    async def accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.accepted += 1
        self.writers.append(writer)
        if not self.answers:
            return
        database = urlsplit(WORKER_URL)
        from_database, to_database = await asyncio.open_connection(database.hostname, database.port)
        self.writers.append(to_database)
        self.pumps.add(asyncio.create_task(self.pump(reader, to_database)))
        self.pumps.add(asyncio.create_task(self.pump(from_database, writer)))

    async def pump(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while data := await reader.read(65536):
                if self.drops_connection:  # these data are the reply
                    self.drops_connection = False
                    break
                if self.loses_commit_reply and b"COMMIT" in data:
                    self.loses_commit_reply = False
                    self.drops_connection = True
                await asyncio.sleep(self.delay)
                writer.write(data)
        except OSError:
            pass
        writer.close()

    def silence(self) -> None:
        """Nothing passes over the connections made so far, and neither side is told."""
        for pump in self.pumps:
            pump.cancel()


@pytest.fixture
async def proxy() -> AsyncIterator[Proxy]:
    proxy = Proxy()
    server = await asyncio.start_server(proxy.accept, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    address = urlsplit(WORKER_URL)
    netloc = f"{address.username}:{address.password}@127.0.0.1:{port}"
    proxy.url = address._replace(netloc=netloc).geturl()
    yield proxy
    server.close()
    proxy.silence()
    for writer in proxy.writers:
        writer.close()


async def test_recovers_when_an_idle_connection_goes_silent(telemetry, proxy):
    telemetry.log("pool empty")
    async with running(worker_for(FakeProvider(), proxy.url, database_seconds=1)):
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)
        proxy.silence()
        await wait_until(lambda: proxy.accepted > 1)
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)


async def test_recovers_when_the_connection_goes_silent_in_the_middle_of_a_job(telemetry, proxy):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    provider = HeldProvider()
    async with running(worker_for(provider, proxy.url, investigation_seconds=2)):
        await asyncio.wait_for(provider.asked.wait(), 10)
        proxy.silence()
        provider.released.set()
        await wait_for_status(telemetry, first, "failed", "timeout", "failed")
        await wait_for_status(telemetry, second, *COMPLETED)


async def test_recovers_when_the_server_accepts_but_never_answers(telemetry, proxy):
    telemetry.log("pool empty")
    proxy.answers = False
    async with running(worker_for(FakeProvider(), proxy.url, database_seconds=0.3)):
        await wait_until(lambda: proxy.accepted > 1)
        proxy.answers = True
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)


async def test_keeps_a_result_whose_commit_was_not_confirmed(telemetry, proxy, caplog, monkeypatch):
    finish = investigation_module._finish

    async def finish_before_the_loss(*args: Any) -> None:
        await finish(*args)
        proxy.loses_commit_reply = True  # so it is the commit of the result, not of a step

    monkeypatch.setattr(investigation_module, "_finish", finish_before_the_loss)
    caplog.set_level(logging.INFO)
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    async with running(worker_for(FakeProvider(), proxy.url)):
        await wait_until(lambda: "attempt_finished" in caplog.text)
    assert not proxy.loses_commit_reply
    assert [line["errorType"] for line in log_lines(caplog, "worker_error")] == ["OperationalError"]
    assert telemetry.status(investigation_id) == COMPLETED
    [finished] = log_lines(caplog, "attempt_finished")
    assert (finished["status"], finished["errorCode"]) == ("completed", None)


async def test_goes_on_when_a_failure_cannot_be_saved(telemetry, monkeypatch, caplog):
    async def refuse(*_: object) -> tuple[str, str | None]:
        raise psycopg.OperationalError(SECRET)

    monkeypatch.setattr(worker_module, "retry_later", refuse)
    caplog.set_level(logging.INFO)
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    async with running(worker_for(FailingProvider(ValueError(SECRET)))):
        await wait_for_status(telemetry, second, *COMPLETED)
    assert telemetry.status(first) == ("running", None, "running")
    errors = [line["errorType"] for line in log_lines(caplog, "worker_error")]
    assert errors == ["ValueError", "OperationalError"]
    finished = log_lines(caplog, "attempt_finished")[0]
    assert (finished["status"], finished["errorCode"]) == (None, "internal_error")


async def test_stop_finishes_the_current_job_and_takes_no_other(telemetry):
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    second = telemetry.start_investigation()
    provider = HeldProvider()
    worker = worker_for(provider)
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(provider.asked.wait(), 10)
    worker.stop()
    provider.released.set()
    await asyncio.wait_for(task, 10)
    assert telemetry.status(first) == COMPLETED
    assert telemetry.status(second) == ("queued", None, "queued")


async def test_takes_no_job_when_stopped_while_connecting(telemetry, proxy):
    investigation_id = telemetry.start_investigation()
    proxy.delay = 0.3
    worker = worker_for(FakeProvider(), proxy.url)
    task = asyncio.create_task(worker.run())
    await wait_until(lambda: proxy.accepted == 1)
    worker.stop()
    await asyncio.wait_for(task, 10)
    assert telemetry.status(investigation_id) == ("queued", None, "queued")


@pytest.mark.parametrize("url", [WORKER_URL, "postgresql://worker@127.0.0.1:1/none"])
async def test_stop_interrupts_the_waits(telemetry, monkeypatch, url):
    waiting = asyncio.Event()
    worker = worker_for(FakeProvider(), url, idle_seconds=60, error_seconds=60)
    pause = worker._pause

    async def noticed_pause(seconds: float) -> None:
        waiting.set()
        await pause(seconds)

    monkeypatch.setattr(worker, "_pause", noticed_pause)
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(waiting.wait(), 10)
    worker.stop()
    await asyncio.wait_for(task, 5)


async def test_a_cancelled_worker_ends_and_leaves_the_investigation_running(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    provider = HeldProvider()
    task = asyncio.create_task(worker_for(provider).run())
    await asyncio.wait_for(provider.asked.wait(), 10)
    task.cancel()
    done, _ = await asyncio.wait({task}, timeout=5)
    assert done
    assert task.cancelled()
    assert telemetry.status(investigation_id) == ("running", None, "running")


async def test_another_worker_finishes_what_a_killed_one_left(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    provider = HeldProvider()
    killed = asyncio.create_task(worker_for(provider).run())
    await asyncio.wait_for(provider.asked.wait(), 10)
    killed.cancel()
    await asyncio.wait({killed}, timeout=5)
    async with running(worker_for(FakeProvider())):
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)
        assert telemetry.status(investigation_id) == ("running", None, "running")  # the lease holds
        telemetry.expire_lease(investigation_id)
        await wait_for_status(telemetry, investigation_id, *COMPLETED)
    assert telemetry.attempts(investigation_id) == 2
    assert len(telemetry.saved("investigation_reports", "id", investigation_id)) == 1


async def test_gives_up_on_an_investigation_that_keeps_ending_its_worker(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    later = telemetry.start_investigation()
    telemetry.admin.execute(
        "update jobs set status = 'running', attempts = 3, lease_token = gen_random_uuid(), "
        "lease_expires_at = now() where investigation_id = %s",
        [investigation_id],
    )
    provider = FakeProvider()
    async with running(worker_for(provider)):
        await wait_for_status(telemetry, investigation_id, "failed", "worker_lost", "failed")
        await wait_for_status(telemetry, later, *COMPLETED)


async def test_stops_working_on_a_cancelled_investigation(telemetry, caplog):
    caplog.set_level(logging.INFO)
    telemetry.log("pool empty")
    first = telemetry.start_investigation()
    provider = HeldProvider()  # never released
    async with running(worker_for(provider, renew_seconds=0.1)):
        await asyncio.wait_for(provider.asked.wait(), 10)
        telemetry.cancel(first)
        await wait_for_status(telemetry, telemetry.start_investigation(), *COMPLETED)
    assert telemetry.status(first) == ("cancelled", None, "cancelled")
    assert telemetry.saved("investigation_reports", "id", first) == []
    assert [line["investigationId"] for line in log_lines(caplog, "lease_lost")] == [str(first)]
    assert log_lines(caplog, "worker_error") == []


def log_lines(caplog: pytest.LogCaptureFixture, event: str) -> list[dict[str, object]]:
    lines = [
        json.loads(record.getMessage()) for record in caplog.records if record.name == "app.worker"
    ]
    return [line for line in lines if line["event"] == event]


async def test_logs_ids_and_status_but_no_telemetry(telemetry, caplog, capfd):
    caplog.set_level(logging.INFO)
    telemetry.log(SECRET)
    retried = telemetry.start_investigation(SECRET)
    completed = telemetry.start_investigation(SECRET)
    url = WORKER_URL.replace("worker_dev", "wrong-password")
    async with running(worker_for(FakeProvider(), url)):
        await wait_until(lambda: "worker_error" in caplog.text)
    async with running(worker_for(FailingProvider(ValueError(SECRET)))):
        await wait_for_status(telemetry, completed, *COMPLETED)

    assert log_lines(caplog, "attempt_started") == [
        {"event": "attempt_started", "investigationId": str(id), "attempt": attempt}
        for id, attempt in ((retried, 1), (retried, 2), (completed, 1))
    ]
    finished = log_lines(caplog, "attempt_finished")
    for line in finished:
        duration = line.pop("durationMs")
        assert isinstance(duration, int)
        assert 0 <= duration < 15_000
    assert finished == [
        {
            "event": "attempt_finished",
            "investigationId": str(retried),
            "attempt": 1,
            "status": "queued",
            "errorCode": "internal_error",
        },
        {
            "event": "attempt_finished",
            "investigationId": str(retried),
            "attempt": 2,
            "status": "completed",
            "errorCode": None,
        },
        {
            "event": "attempt_finished",
            "investigationId": str(completed),
            "attempt": 1,
            "status": "completed",
            "errorCode": None,
        },
    ]
    assert log_lines(caplog, "worker_error")[-1] == {
        "event": "worker_error",
        "investigationId": str(retried),
        "errorType": "ValueError",
    }
    captured = capfd.readouterr()
    for secret in (SECRET, "wrong-password", "worker_dev", "postgresql://"):
        assert secret not in caplog.text + captured.out + captured.err


def client_for(url: str = WORKER_URL) -> TestClient:
    # The same event loop main() uses; async psycopg needs it on Windows.
    return TestClient(
        main_module.create_app(settings_for(url)),
        backend_options={"loop_factory": asyncio.SelectorEventLoop},
    )


def wait_in_thread(condition: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 15
    while not condition():
        assert time.monotonic() < deadline
        time.sleep(0.02)


def test_health_and_ready_still_answer_while_the_worker_runs(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    with client_for() as client:
        wait_in_thread(lambda: telemetry.status(investigation_id) == COMPLETED)
        health, ready = client.get("/health"), client.get("/ready")
        assert (health.status_code, health.json()) == (200, {"status": "ok"})
        assert (ready.status_code, ready.json()) == (200, {"status": "ready"})


@pytest.mark.parametrize("can_save", [True, False])
def test_shutdown_does_not_wait_forever_for_a_job(telemetry, monkeypatch, can_save):
    async def hang(*_: object) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(main_module, "SHUTDOWN_SECONDS", 0.2)
    monkeypatch.setattr(main_module, "create_provider", lambda _: EndlessProvider())
    if not can_save:
        monkeypatch.setattr(worker_module, "give_back", hang)
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    with client_for():
        wait_in_thread(lambda: telemetry.status(investigation_id)[0] == "running")
        started = time.monotonic()
    assert time.monotonic() - started < 5
    # If it cannot be given back, its lease runs out.
    status = "queued" if can_save else "running"
    assert telemetry.status(investigation_id) == (status, None, status)


class EndlessProvider(FakeProvider):
    async def analyze(self, instructions: str, data: str, schema: dict[str, object]) -> Reply[str]:
        await asyncio.Event().wait()
        raise AssertionError


async def test_gives_an_unfinished_job_back(telemetry):
    telemetry.log("pool empty")
    investigation_id = telemetry.start_investigation()
    worker = worker_for(EndlessProvider())
    task = asyncio.create_task(worker.run())
    await wait_until(lambda: telemetry.status(investigation_id)[0] == "running")
    worker.abandon()
    await asyncio.wait_for(task, 5)
    assert telemetry.status(investigation_id) == ("queued", None, "queued")
    assert telemetry.attempts(investigation_id) == 0
    async with running(worker_for(FakeProvider())):
        await wait_for_status(telemetry, investigation_id, *COMPLETED)
    assert telemetry.attempts(investigation_id) == 1
    assert ended(telemetry, investigation_id) == [{"status": "completed"}]


async def test_connections_do_not_hold_locks_or_hang_forever():
    connection = await worker_for(FakeProvider())._connect()
    async with connection:
        cursor = await connection.execute("show idle_in_transaction_session_timeout")
        assert await cursor.fetchone() == ("30s",)
        parameters = connection.info.get_parameters()
    assert parameters["keepalives_idle"] == "10"
    assert parameters["keepalives_interval"] == "5"
    assert parameters["keepalives_count"] == "3"


async def test_the_server_ends_a_transaction_that_is_left_open(monkeypatch):
    monkeypatch.setattr(worker_module, "IDLE_IN_TRANSACTION_SECONDS", 1)
    async with await worker_for(FakeProvider())._connect() as connection:
        await connection.execute("begin")
        await asyncio.sleep(1.5)
        with pytest.raises(psycopg.errors.IdleInTransactionSessionTimeout):
            await connection.execute("select 1")


@contextmanager
def program(folder: Path, port: int, changes: str = "") -> Iterator[subprocess.Popen[bytes]]:
    """Run the real program, with its output in two files."""
    code = f"from app import main\nmain.PORT = {port}\n{changes}\nmain.main()"
    with (folder / "out").open("wb") as out, (folder / "err").open("wb") as err:
        process = subprocess.Popen(  # noqa: S603
            [sys.executable, "-c", code],
            cwd=Path(main_module.__file__).parent.parent,
            env={**os.environ, "DATABASE_URL": WORKER_URL, **FAKE_MODEL},
            stdout=out,
            stderr=err,
        )
        try:
            yield process
        finally:
            process.kill()
            process.wait(10)


@pytest.fixture
def free_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as server:
        return server.getsockname()[1]


def test_the_program_prints_only_its_log_lines_on_stdout(telemetry, tmp_path, free_port):
    telemetry.log("pool empty")
    output = tmp_path / "out"
    with program(tmp_path, free_port):
        wait_in_thread(lambda: "Uvicorn running" in (tmp_path / "err").read_text())
        with urllib.request.urlopen(f"http://127.0.0.1:{free_port}/health", timeout=5) as response:
            assert response.status == 200
        investigation_id = telemetry.start_investigation()
        wait_in_thread(lambda: "attempt_finished" in output.read_text())
    lines = [json.loads(line) for line in output.read_text().splitlines()]
    assert [line["event"] for line in lines] == ["attempt_started", "attempt_finished"]
    assert lines[1]["investigationId"] == str(investigation_id)
    assert lines[1]["status"] == "completed"


def test_the_program_ends_when_the_worker_ends_unexpectedly(tmp_path, free_port):
    changes = f"""
async def run(self):
    raise ValueError("{SECRET}")
main.Worker.run = run
"""
    with program(tmp_path, free_port, changes) as process:
        assert process.wait(15) == 1
    assert json.loads((tmp_path / "out").read_text()) == {
        "event": "worker_error",
        "errorType": "ValueError",
    }
    assert SECRET not in (tmp_path / "err").read_text()
