import json
import logging
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import langsmith.utils
import pytest
from langchain_core.tracers.langchain import wait_for_all_tracers

from app import ollama as ollama_module
from app.config import load_settings
from app.llm import LlmFailed, Reply, ToolCall, answer_schema, create_provider
from app.ollama import OllamaProvider

pytestmark = pytest.mark.anyio

SECRET = "secret-telemetry"
SCHEMA = answer_schema(["E1"])
TOOL = {
    "type": "function",
    "function": {
        "name": "list_metrics",
        "description": "d",
        "parameters": {"type": "object", "properties": {"service": {"type": "string"}}},
    },
}
ANSWER = json.dumps({"summary": "The pool ran empty", "hypotheses": [], "next_steps": []})


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: "Server"

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.requests.append(
            json.loads(body) if self.path == "/api/chat" else {"path": self.path}
        )
        self.close_connection = True
        try:
            self.server.respond(self)
        except OSError:
            pass  # the client went away

    def do_CONNECT(self) -> None:
        self.server.requests.append({"path": self.path})
        self.send_error(502)

    def do_GET(self) -> None:
        self.do_POST()

    def end_headers(self) -> None:
        self.send_header("Connection", "close")  # or the next call may use the closed connection
        super().end_headers()

    def start_answer(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

    def send_line(self, content: str, **fields: object) -> None:
        message = {"role": "assistant", "content": content}
        line = json.dumps({"model": "m", "message": message, "done": False, **fields}) + "\n"
        self.wfile.write(f"{len(line):x}\r\n{line}\r\n".encode())
        self.wfile.flush()

    def end_answer(self) -> None:
        self.wfile.write(b"0\r\n\r\n")

    def log_message(self, *args: object) -> None:
        pass


class Server(ThreadingHTTPServer):
    """Answers like Ollama, and records what it is asked."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests: list[dict[str, Any]] = []
        self.respond: Callable[[Handler], None] = lambda handler: handler.send_error(500)
        self.url = f"http://127.0.0.1:{self.server_port}"

    def answers(self, text: str, done_reason: str = "stop") -> None:
        def respond(handler: Handler) -> None:
            half = len(text) // 2
            handler.start_answer()
            handler.send_line(text[:half])
            handler.send_line(text[half:])
            handler.send_line(
                "", done=True, done_reason=done_reason, prompt_eval_count=12, eval_count=34
            )
            handler.end_answer()

        self.respond = respond

    def fails(self, status: int, **headers: str) -> None:
        def respond(handler: Handler) -> None:
            body = json.dumps({"error": SECRET}).encode()
            handler.send_response(status)
            for name, value in headers.items():
                handler.send_header(name, value)
            handler.send_header("Content-Length", str(len(body)))
            handler.end_headers()
            handler.wfile.write(body)

        self.respond = respond


@contextmanager
def running_server() -> Iterator[Server]:
    with Server() as server:
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        yield server
        server.shutdown()


@pytest.fixture
def ollama() -> Iterator[Server]:
    with running_server() as server:
        yield server


@pytest.fixture
def other_server() -> Iterator[Server]:
    with running_server() as server:
        yield server


def provider_for(server: Server, **limits: float) -> OllamaProvider:
    return OllamaProvider(server.url, "qwen3.5:4b", **limits)


async def assert_fails(provider: OllamaProvider, code: str) -> None:
    with pytest.raises(LlmFailed) as error:
        await provider.analyze("the instructions", SECRET, SCHEMA)
    assert error.value.code == code
    with pytest.raises(LlmFailed) as error:
        await provider.choose_checks("the instructions", SECRET, [TOOL])
    assert error.value.code == code
    assert str(error.value) == code
    assert error.value.__cause__ is None
    assert error.value.__suppress_context__ or error.value.__context__ is None


def test_the_settings_choose_the_model():
    settings = load_settings({"DATABASE_URL": "postgresql://db", "OLLAMA_MODEL": "other:1b"})
    provider = create_provider(settings)
    assert isinstance(provider, OllamaProvider)
    assert (provider.model, provider.is_test) == ("other:1b", False)


async def test_asks_the_model_for_the_answer_format(ollama):
    ollama.answers(ANSWER)
    reply = await provider_for(ollama).analyze("the instructions", "the data", SCHEMA)
    assert reply == Reply(ANSWER, 12, 34)
    [request] = ollama.requests
    assert request["model"] == "qwen3.5:4b"
    assert request["think"] is False
    assert request["format"] == SCHEMA
    assert not request.get("tools")
    assert request["options"] == {"num_ctx": 16384, "num_predict": 3000, "temperature": 0.2}
    assert [(m["role"], m["content"]) for m in request["messages"]] == [
        ("system", "the instructions"),
        ("user", "the data"),
    ]


def answers_with_calls(server: Server, *calls: object) -> None:
    def respond(handler: Handler) -> None:
        handler.start_answer()
        message = {"role": "assistant", "content": "", "tool_calls": calls}
        handler.send_line("", message=message)
        handler.send_line("", done=True, done_reason="stop", prompt_eval_count=12, eval_count=34)
        handler.end_answer()

    server.respond = respond


async def test_asks_the_model_to_choose_tools(ollama):
    arguments = {"service": "shop"}
    answers_with_calls(ollama, {"function": {"name": "list_metrics", "arguments": arguments}})
    reply = await provider_for(ollama).choose_checks("the instructions", "the data", [TOOL])
    assert reply == Reply([ToolCall("list_metrics", arguments)], 12, 34)
    [request] = ollama.requests
    assert request["tools"] == [TOOL]
    assert not request.get("format")
    assert [message["content"] for message in request["messages"]] == [
        "the instructions",
        "the data",
    ]


async def test_the_model_chooses_no_tool(ollama):
    ollama.answers("done")
    reply = await provider_for(ollama).choose_checks("the instructions", "the data", [TOOL])
    assert reply == Reply([], 12, 34)


@pytest.mark.parametrize(
    "call",
    [
        {"function": {"name": "list_metrics", "arguments": SECRET}},
        {"function": {"name": "list_metrics"}},
        {"function": {"arguments": {}}},
        SECRET,
    ],
)
async def test_a_tool_call_that_cannot_be_read(ollama, call):
    answers_with_calls(ollama, call)
    with pytest.raises(LlmFailed) as error:
        await provider_for(ollama).choose_checks("the instructions", SECRET, [TOOL])
    assert error.value.code == "invalid_model_output"
    assert SECRET not in repr(error.value)


async def test_logs_the_use_of_the_model_without_any_text(ollama, caplog):
    ollama.answers(ANSWER)
    with caplog.at_level(logging.INFO, "app.worker"):
        await provider_for(ollama).analyze("the instructions", SECRET, SCHEMA)
    [record] = [record for record in caplog.records if record.name == "app.worker"]
    line = json.loads(record.message)
    assert line.pop("durationMs") >= 0
    assert line == {
        "event": "model_called",
        "model": "qwen3.5:4b",
        "inputTokens": 12,
        "outputTokens": 34,
    }


async def test_ollama_is_not_running():
    with socket.create_server(("127.0.0.1", 0)) as server:
        port = server.getsockname()[1]
    await assert_fails(OllamaProvider(f"http://127.0.0.1:{port}", "m"), "llm_unavailable")


async def test_the_host_of_ollama_does_not_exist():
    await assert_fails(OllamaProvider("http://ollama.invalid:11434", "m"), "llm_unavailable")


async def test_the_host_of_ollama_never_replies(monkeypatch):
    monkeypatch.setattr(ollama_module, "_CONNECT_SECONDS", 0.5)
    started = time.monotonic()
    # An address for documentation, which no computer has.
    await assert_fails(OllamaProvider("http://192.0.2.1:11434", "m"), "llm_unavailable")
    assert time.monotonic() - started < 5


async def test_the_model_is_not_downloaded(ollama):
    ollama.fails(404)
    await assert_fails(provider_for(ollama), "llm_model_missing")


@pytest.mark.parametrize("status", [400, 500])
async def test_ollama_reports_an_error(ollama, status):
    ollama.fails(status)
    await assert_fails(provider_for(ollama), "llm_error")


async def test_ollama_reports_an_error_during_the_answer(ollama):
    def respond(handler: Handler) -> None:
        handler.start_answer()
        handler.send_line(ANSWER[:10])
        handler.send_line("", error=SECRET)
        handler.end_answer()

    ollama.respond = respond
    await assert_fails(provider_for(ollama), "llm_error")


@pytest.mark.parametrize("ends_cleanly", [False, True])
async def test_the_connection_breaks_during_the_answer(ollama, ends_cleanly):
    def respond(handler: Handler) -> None:
        handler.start_answer()
        handler.send_line(ANSWER[: len(ANSWER) // 2])
        if ends_cleanly:
            handler.end_answer()

    ollama.respond = respond
    await assert_fails(provider_for(ollama), "llm_unavailable")


async def test_the_answer_was_cut_off(ollama):
    ollama.answers(ANSWER, done_reason="length")
    await assert_fails(provider_for(ollama), "invalid_model_output")


async def test_the_model_never_stops(ollama):
    def respond(handler: Handler) -> None:
        handler.start_answer()
        while True:
            handler.send_line("word ")
            time.sleep(0.02)

    ollama.respond = respond
    started = time.monotonic()
    await assert_fails(provider_for(ollama, call_seconds=0.3), "timeout")
    assert time.monotonic() - started < 2


@pytest.fixture
def fresh_langsmith() -> Iterator[None]:
    """LangSmith reads each environment variable only once."""
    langsmith.utils.get_env_var.cache_clear()
    yield
    langsmith.utils.get_env_var.cache_clear()


async def test_telemetry_goes_only_to_ollama(ollama, other_server, monkeypatch, fresh_langsmith):
    for name in ("LANGSMITH_TRACING", "LANGCHAIN_TRACING_V2"):
        monkeypatch.setenv(name, "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "key-123")
    for name in ("LANGSMITH_ENDPOINT", "HTTP_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, other_server.url)
    monkeypatch.setenv("NO_PROXY", "")
    ollama.answers(ANSWER)
    await provider_for(ollama).analyze("i", SECRET, SCHEMA)
    wait_for_all_tracers()
    assert len(ollama.requests) == 1
    assert other_server.requests == []


async def test_a_redirect_is_not_followed(ollama, other_server):
    other_server.answers(ANSWER)
    ollama.fails(307, Location=f"{other_server.url}/api/chat")
    await assert_fails(provider_for(ollama), "llm_error")
    assert other_server.requests == []
