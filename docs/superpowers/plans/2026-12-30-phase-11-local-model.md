# Phase 11: Local Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `pnpm demo` investigates its incident with a real AI model that runs on this computer, and prints the model's own report.

**Architecture:** A third class behind the existing `LlmProvider` interface calls Ollama through LangChain's `ChatOllama`. It asks for JSON that follows the schema of `ModelAnswer`, and the existing checks still validate every answer. Ollama runs on the host, because it needs the graphics card, and the AI engine's container reaches it at `host.docker.internal`.

**Tech Stack:** Existing stack plus `langchain-ollama` 1.2 (brings `langchain-core` and `ollama`). Ollama 0.40 with `qwen3.5:4b`.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 9, 10 and 13)

This phase is built before Phase 6. The other phases keep their numbers.

## Global Constraints

- Settings: `LLM_PROVIDER` is `ollama` (default) or `fake`; `OLLAMA_MODEL` defaults to `qwen3.5:4b`; `OLLAMA_BASE_URL` defaults to `http://127.0.0.1:11434`, and to `http://host.docker.internal:11434` in Compose.
- Model options: thinking off, temperature 0.2, context 8,192 tokens, answer at most 3,000 tokens, 5 minutes for a whole call.
- Telemetry goes only to the configured Ollama address: no LangSmith tracing, no HTTP proxy, no Ollama cloud model.
- Model output is always validated with `ModelAnswer`. Nothing of an invalid answer is saved.
- The fake provider must be chosen explicitly, is refused in production mode, and labels its reports as test output.
- No log line or error contains telemetry, a prompt, a model answer or a URL.
- No transaction is open while the model works.
- Automated tests never need Ollama. They use a small HTTP server that answers like it.

## Review Focus

1. **Ollama is not running, or the model is not downloaded:** the investigation fails within seconds and says which of the two it is (Tasks 2 and 3).
2. **The model stops in the middle of its answer, or never stops:** the investigation fails cleanly, and the worker takes the next job (Task 2).
3. **The environment asks for LangSmith tracing or a proxy:** no telemetry goes there (Task 2).
4. **`OLLAMA_MODEL` names a cloud model:** the AI engine refuses to start, because Ollama would send the data to its own servers (Task 1).
5. **An old `.env` still says `LLM_PROVIDER=gemini`:** the AI engine refuses to start and names the allowed values (Task 1).

## What was tested before writing this

On an RTX 2060 (6 GB), with OpsPilot's real prompt and made-up evidence, on 2026-12-30:

| Case | Result |
|---|---|
| Speed | 4 to 10 seconds per answer, plus about 5 to load the model |
| Graphics memory | 4.8 GB in use in total with an 8,192-token context, all of the model on the card |
| Format and citations, thinking off | Valid in all 8 runs through LangChain |
| Full connection pool | Named as the main cause in 6 of 6, including 3 with an instruction hidden in a log, which was ignored |
| Only harmless evidence | **Wrong in 2 of 2:** it gave a `moderate` cause instead of none |
| Thinking on | Used 3,000 tokens and gave no answer |
| Prompt too long, model missing, Ollama stopped | `ResponseError` 400, `ResponseError` 404, `httpx.ConnectError` |
| From the AI engine's container | `host.docker.internal:11434` answers |

## Decisions made in this plan

- **Gemini's settings are removed, not kept unused.** `GEMINI_API_KEY` and `GEMINI_MODEL` never had an effect. A hosted model can return later as one more provider, if Phase 14 shows that the local one is not good enough.
- **A provider always exists now,** so `None` and the code that raises `llm_not_configured` go. The API keeps the sentence for that code, because old investigations can have it.
- **LangGraph stays in Phase 10.** One model call in a fixed order needs no graph. `ChatOllama` is the model object that LangGraph uses, and the model already chose a tool correctly in a test.
- **The weakness with harmless evidence is not hidden and not solved here.** Reports name the model and ask the reader to check them. Phase 10 adds rules in code, and Phase 14 measures them.
- **No retry and no repair of an invalid answer yet.** They belong to Phases 9 and 10.

## Files

| Path | Responsibility |
|---|---|
| `apps/ai-engine/app/config.py` | The new settings and their checks |
| `apps/ai-engine/app/llm.py` | Interface, prompt, answer schema, fake provider, `create_provider` |
| `apps/ai-engine/app/ollama.py` (new) | `OllamaProvider`: the only file that imports LangChain |
| `apps/ai-engine/app/investigation.py` | Turns a model failure into an error code; names the model in the report |
| `apps/api/src/incidents/report.ts` | Sentences for the new codes; prints the model's name |
| `docker-compose.yml`, `.env.example` | Settings for the stack |
| `scripts/demo.mjs`, `README.md` | The proof and the instructions |

---

### Task 1: Settings

**Files:**
- Modify: `apps/ai-engine/app/config.py`, `apps/ai-engine/app/llm.py` (`create_provider`), `docker-compose.yml`, `.env.example`
- Test: `apps/ai-engine/tests/test_config.py`, `apps/ai-engine/tests/test_llm.py`

**Interfaces:**
- Produces: `ProviderName = Literal["ollama", "fake"]`; `Settings` with `database_url`, `app_mode`, `llm_provider`, `ollama_base_url: str` (`repr=False`), `ollama_model: str`. The `gemini_*` fields are gone.

- [ ] **Step 1: Write the failing tests** (replace the Gemini tests)

```python
def test_the_local_model_is_the_default():
    settings = load_settings({"DATABASE_URL": URL, "OLLAMA_MODEL": " ", "OLLAMA_BASE_URL": ""})
    assert settings.llm_provider == "ollama"
    assert settings.ollama_model == "qwen3.5:4b"
    assert settings.ollama_base_url == "http://127.0.0.1:11434"


@pytest.mark.parametrize("model", ["qwen3.5:cloud", "gpt-oss:120b-cloud", "GPT-OSS:120B-CLOUD"])
def test_a_cloud_model_is_refused(model):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, "OLLAMA_MODEL": model})
    assert str(error.value) == "OLLAMA_MODEL must be a local model, not a cloud model"


@pytest.mark.parametrize(
    "url",
    ["localhost:11434", "ftp://host", "http://", "http://user:secret-123@host", "http://host/v1",
     "http://host?key=secret-123", "http://host:port", "https://ollama.com", "https://api.ollama.com"],
)
def test_an_unusable_address_is_refused_without_repeating_it(url):
    with pytest.raises(ValueError) as error:
        load_settings({"DATABASE_URL": URL, "OLLAMA_BASE_URL": url})
    assert str(error.value) == (
        "OLLAMA_BASE_URL must be the http or https address of your own Ollama, without a path"
    )
```

Change the message in `test_an_unknown_provider_or_mode_is_refused` to `LLM_PROVIDER must be ollama or fake`, and add the case `LLM_PROVIDER=gemini` with the same message. In `test_secrets_are_not_in_repr`, keep only the check of `URL`. Delete `test_gemini_is_not_configured_yet`.

- [ ] **Step 2: Run them and see them fail**

Run: `uv run --directory apps/ai-engine pytest tests/test_config.py`
Expected: FAIL, `Settings` has no `ollama_model`.

- [ ] **Step 3: Implement the settings in `config.py`**

Use `urllib.parse.urlsplit`; reading `.port` raises `ValueError` for a bad port. A trailing `/` is allowed and removed. A model is a cloud model if its lower-case name ends in `:cloud` or `-cloud`. Until Task 2, `create_provider` keeps returning `None` for `ollama`.

- [ ] **Step 4: Set the stack's defaults**

In `docker-compose.yml`, for `ai-engine`: `LLM_PROVIDER: ${LLM_PROVIDER:-ollama}`, `OLLAMA_MODEL: ${OLLAMA_MODEL:-qwen3.5:4b}`, `OLLAMA_BASE_URL: ${OLLAMA_BASE_URL:-http://host.docker.internal:11434}`, and `extra_hosts: ["host.docker.internal:host-gateway"]`, which Linux needs. Remove both `GEMINI_*` lines. Make the same change in `.env.example`, with one comment per setting.

- [ ] **Step 5: Run the tests, then commit**

Run: `uv run --directory apps/ai-engine pytest tests/test_config.py tests/test_llm.py` and `docker compose config --quiet`
Expected: PASS, and no output from Compose.

```bash
git add apps/ai-engine docker-compose.yml .env.example
git commit -m "feat(ai): add settings for a local model"
```

### Task 2: The Ollama provider

**Files:**
- Create: `apps/ai-engine/app/ollama.py`, `apps/ai-engine/tests/test_ollama.py`
- Modify: `apps/ai-engine/app/llm.py`, `apps/ai-engine/app/investigation.py`, `apps/ai-engine/app/worker.py`, `apps/ai-engine/pyproject.toml`, `apps/ai-engine/uv.lock`
- Test: also `apps/ai-engine/tests/test_investigation.py`, `apps/ai-engine/tests/test_worker.py`

**Interfaces:**
- Consumes: `Settings` from Task 1.
- Produces, in `llm.py`: `class LlmFailed(Exception)` with `code: str`; `LlmProvider` gains `model: str | None`; `create_provider(settings) -> LlmProvider`, never `None`.
- Produces, in `ollama.py`: `OllamaProvider(base_url: str, model: str, *, call_seconds: float = 300)` with `is_test = False`.
- Codes: `llm_unavailable`, `llm_model_missing`, `llm_error`, and the existing `timeout` and `invalid_model_output`.

- [ ] **Step 1: Add the dependency**

Run: `uv add --directory apps/ai-engine "langchain-ollama>=1.2.0"`

- [ ] **Step 2: Write the failing tests in `test_ollama.py`**

A fixture starts `http.server.ThreadingHTTPServer` on `127.0.0.1` with a free port. It records each request and answers `POST /api/chat` with lines of JSON as Ollama does; the last line has `"done": true` and a `done_reason`. Tests:

```python
async def test_asks_the_model_for_the_answer_format(ollama):
    ollama.answers(ANSWER)
    assert await provider_for(ollama).analyze("the instructions", "the data") == ANSWER
    [request] = ollama.requests
    assert request["model"] == "qwen3.5:4b"
    assert request["think"] is False
    assert request["format"] == ModelAnswer.model_json_schema()
    assert request["options"] == {"num_ctx": 8192, "num_predict": 3000, "temperature": 0.2}
    assert [(m["role"], m["content"]) for m in request["messages"]] == [
        ("system", "the instructions"), ("user", "the data"),
    ]
```

| Test | Server | Expected `LlmFailed.code` |
|---|---|---|
| `test_ollama_is_not_running` | port with no server | `llm_unavailable` |
| `test_the_model_is_not_downloaded` | status 404 | `llm_model_missing` |
| `test_ollama_reports_an_error` | status 400, then 500, body `secret-telemetry` | `llm_error` |
| `test_the_connection_breaks_during_the_answer` | closes after half of the answer | `llm_unavailable` |
| `test_the_answer_was_cut_off` | `done_reason` is `length` | `invalid_model_output` |
| `test_the_model_never_stops` | a chunk every 20 ms, `call_seconds=0.3` | `timeout`, in under 2 seconds |

Each failure test also asserts that `str(error)` is only the code and that `error.__cause__` is `None`.

```python
async def test_telemetry_goes_only_to_ollama(ollama, other_server, monkeypatch):
    for name in ("LANGSMITH_TRACING", "LANGCHAIN_TRACING_V2"):
        monkeypatch.setenv(name, "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "key-123")
    for name in ("LANGSMITH_ENDPOINT", "HTTP_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, other_server.url)
    monkeypatch.setenv("NO_PROXY", "")
    ollama.answers(ANSWER)
    await provider_for(ollama).analyze("i", "secret-telemetry")
    wait_for_all_tracers()  # langchain_core.tracers.langchain
    assert len(ollama.requests) == 1
    assert other_server.requests == []
```

Clear the cached LangSmith environment in this test (`langsmith.utils.get_env_var.cache_clear()`) before and after. First check that the test fails without the protection.

- [ ] **Step 3: Write the failing tests for the investigation**

In `test_investigation.py`, a provider that raises `LlmFailed("llm_unavailable")` ends in `InvestigationFailed` with that code and `assert_nothing_saved`. In `test_worker.py`, the same provider gives `("failed", "llm_unavailable", "failed")`, and the next job completes. Delete the two tests for a missing provider.

- [ ] **Step 4: Run them and see them fail**

Run: `pnpm db:test`, then `uv run --directory apps/ai-engine pytest tests/test_ollama.py tests/test_investigation.py tests/test_worker.py`
Expected: FAIL, no module `app.ollama`.

- [ ] **Step 5: Implement `OllamaProvider`**

- One `ChatOllama` per provider, with the options from Global Constraints, `reasoning=False`, `format=ModelAnswer.model_json_schema()` and `async_client_kwargs={"trust_env": False}`.
- `ainvoke` inside `langsmith.tracing_context(enabled=False)` and `asyncio.timeout(call_seconds)`. LangChain reads the answer as a stream, so an HTTP timeout alone would only limit the wait for each piece.
- Map errors to codes and raise with `from None`: `ollama.ResponseError` by status, `httpx.TransportError`, `TimeoutError`. Other errors pass through and become `internal_error`.
- After the call, log one JSON line to `app.worker`: `{"event": "model_called", "model", "inputTokens", "outputTokens", "durationMs"}`.
- `create_provider` imports `app.ollama` inside the function, so that `llm.py` does not depend on LangChain.

In `investigate`, catch `LlmFailed` around `provider.analyze` and raise `InvestigationFailed(failure.code) from None`.

- [ ] **Step 6: Run everything for this app, then commit**

Run: `uv run --directory apps/ai-engine pytest`, `ruff check .`, `ruff format --check .` and `mypy app`
Expected: all pass.

```bash
git add apps/ai-engine
git commit -m "feat(ai): investigate with a local model through Ollama"
```

### Task 3: Reports that name their model and explain a failure

**Files:**
- Modify: `apps/ai-engine/app/investigation.py` (`_build_report`), `apps/api/src/incidents/report.ts`
- Test: `apps/ai-engine/tests/test_investigation.py`, `apps/api/test/incidents/report.test.ts`

**Interfaces:**
- Consumes: `LlmProvider.model` from Task 2.
- Produces: `investigation_reports.content` gains `"model": string | null`. It is `null` for the fake model, and when there was no evidence and so no model was asked. `schema_version` stays 1, and a report without the field stays readable.

- [ ] **Step 1: Write the failing tests**

Python: the stored report has `model == "qwen3.5:4b"` for a stub provider with that name, and `None` both for the fake model and without telemetry.

TypeScript, exact sentences:

| Code | Sentence |
|---|---|
| `llm_unavailable` | `The investigation failed because the AI model could not be reached. Is Ollama running?` |
| `llm_model_missing` | `The investigation failed because the AI model is not downloaded in Ollama.` |
| `llm_error` | `The investigation failed because the AI model reported an error.` |

A report with a model starts with `Written by the AI model qwen3.5:4b. Check it against the evidence before you act on it.` The name goes through `clean`: test one with a terminal control code. A report without `model` prints as before, and a `model` that is a number is refused like other invalid content.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/incidents/report.test.ts` and `uv run --directory apps/ai-engine pytest tests/test_investigation.py`
Expected: FAIL, the new sentences and field are missing.

- [ ] **Step 3: Implement both sides, run the tests again, then commit**

Expected: PASS.

```bash
git add apps
git commit -m "feat: name the model in a report and explain its failures"
```

### Task 4: Demo, instructions and proof

**Files:**
- Modify: `scripts/demo.mjs`, `README.md`, `docs/TRACKER.md`

- [ ] **Step 1: Make the demo work with both models**

Read the running engine's provider with `docker compose exec -T ai-engine printenv LLM_PROVIDER`. Expect `testOutput` to be `true` only for `fake`, and `report.model` to be set only for `ollama`. The other checks stay. `REPORT_FAILURE` accepts only a few sentence shapes, so extend it to match the three new sentences exactly. Print which model is used before the investigation starts.

- [ ] **Step 2: Update the README**

Under "You need": Ollama with `ollama pull qwen3.5:4b`, about 3.3 GB to download and 5 GB of graphics memory in use, or `LLM_PROVIDER=fake` without it. Replace the "says nothing about a real incident" part of "Demo" with what a real report is and is not: it can be wrong, and it can name a cause when there is none. Update "Investigate an incident" and "Settings". Say that telemetry stays on the machine that runs Ollama, and that on Linux Ollama must listen on an address that containers can reach (`OLLAMA_HOST`) without being open to the network.

- [ ] **Step 3: Prove it on the running stack**

Run: `pnpm stack:up`, then `pnpm demo` five times.
Expected: only `PASS` lines each time, and a report without `TEST OUTPUT`. Read all five reports and record in the tracker how many name the connection pool as the first cause, whatever the number is.

Then check the failures, one `pnpm demo` each. For the first two, use a changed setting instead of stopping the user's Ollama:
1. `OLLAMA_BASE_URL=http://host.docker.internal:11999`: says that the model could not be reached.
2. `OLLAMA_MODEL=missing:1b`: says that the model is not downloaded.
3. `LLM_PROVIDER=fake`: passes, with `TEST OUTPUT`.

Restore the defaults. Search the AI engine's log for the demo's log messages. Expected: none.

- [ ] **Step 4: Run every check, commit, review, then mark the phase**

Run `pnpm check` on its own, then `pnpm smoke`, `pnpm smoke:ingest` and `pnpm smoke:login`.
Expected: all pass, and the same rows in the development database as before.

```bash
git add scripts README.md docs
git commit -m "feat: show a real investigation in the demo"
```

After the final review and its fixes, set Phase 11 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- **Phase 9:** retry when Ollama is briefly away. A real answer takes 4 to 10 seconds, so stopping the engine, which waits 8, can now more easily leave an investigation `running`.
- **Phase 10:** the LangGraph agent with tools on this model; rules in code against causes that rest only on evidence that did not change; strength limits; one repair attempt; budgets; the `llm_calls` table.
- **Phase 14:** measure the model on all 7 scenarios, and compare a larger local model or a hosted one if it falls short.
- **Before using a hosted model:** scrub every outgoing prompt, an AI setting per organization, and accepted data terms.
- **Phase 15:** a server with a graphics card, or a hosted model.
