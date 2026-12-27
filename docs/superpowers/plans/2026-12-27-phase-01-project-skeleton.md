# Phase 1: Project Skeleton Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command starts the API, the AI engine and Postgres in Docker, and a smoke test proves both apps can reach the database.

**Architecture:** A pnpm workspace holds the NestJS API; the Python AI engine is a separate uv project in the same repo. Both expose `/health` (process is up) and `/ready` (database is reachable). There are no tables, tenants or features yet.

**Tech Stack:** Node 26, pnpm 12.16.1, TypeScript 6.0.x, NestJS 12, Vitest 5, `pg` 8; Python 3.13, uv, FastAPI, psycopg 3, pytest; PostgreSQL 18; Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 2, 4, 10, 13 and 15 step 1)

## Global Constraints

- Node 26 LTS, Python 3.13, PostgreSQL 18.
- TypeScript stays at `~6.0.3`: `@nestjs/cli` 12 needs `~6.0.2` and `typescript-eslint` 8 needs `<6.1.0`.
- NestJS 12 is ESM, so `apps/api` uses `"type": "module"`.
- FastAPI serves only `/health` and `/ready`.
- No Redis. No product features in this phase.
- `GEMINI_API_KEY` is blank by default, and everything must start without it.
- Logs and responses never contain connection strings or passwords.
- Host ports bind to `127.0.0.1` only: Postgres 5433, API 3001, AI engine 8000.
- Must work on Windows, macOS and Linux. Lockfiles are committed.

## Review Focus

1. **Database is down or stops later:** `/health` stays 200, `/ready` returns 503 within 3 seconds, and the process does not crash (Tasks 2 and 3).
2. **`DATABASE_URL` missing or blank:** startup fails with a message naming the variable, not a stack trace later (Tasks 2 and 3).
3. **Blank `GEMINI_API_KEY`:** both apps start normally (Task 3).
4. **Wrong database password:** `/ready` returns 503 and the password appears in neither the response nor the logs (Tasks 2 and 3).
5. **Windows line endings:** shell scripts checked out on Windows still run inside Linux containers (Task 1).

## Files

| Path | Responsibility |
|---|---|
| `package.json`, `pnpm-workspace.yaml`, `.node-version` | Workspace, pinned tools, root commands |
| `.gitignore`, `.gitattributes`, `.env.example` | Repo hygiene and documented settings |
| `docker-compose.yml` | Postgres and both apps |
| `apps/api/` | NestJS API |
| `apps/ai-engine/` | Python AI engine |
| `scripts/smoke.mjs` | Proves the running stack works |
| `.github/workflows/ci.yml` | Same checks in CI |
| `README.md` | How to run it |

---

### Task 1: Repository and database

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `.node-version`, `.gitignore`, `.gitattributes`, `.env.example`, `docker-compose.yml`

**Interfaces:**
- Produces: Compose service `postgres`, database `opspilot`, user `opspilot`; host URL `postgresql://opspilot:opspilot_dev@127.0.0.1:5433/opspilot`; container URL uses host `postgres` and port 5432.

- [ ] **Step 1: Prepare the machine**

Start Docker Desktop, then run `fnm install 26` and `uv python install 3.13`.
Run: `docker info --format '{{.ServerVersion}}'`
Expected: a version number, not a connection error.

- [ ] **Step 2: Create the repository**

Run `git init -b main` in `D:\opspilot`.
- `.gitignore`: `node_modules/`, `dist/`, `.venv/`, `__pycache__/`, `.pytest_cache/`, `.ruff_cache/`, `coverage/`, `.env`, `.env.*`, `!.env.example`.
- `.gitattributes`: `* text=auto` and `*.sh text eol=lf`.
- `.node-version`: `26`.
- `pnpm-workspace.yaml`: packages `apps/api`.
- Root `package.json`: private, `"packageManager": "pnpm@12.16.1"`, `"engines": { "node": ">=26 <27" }`.

- [ ] **Step 3: Write `.env.example`**

```dotenv
POSTGRES_PASSWORD=opspilot_dev
DATABASE_URL=postgresql://opspilot:opspilot_dev@127.0.0.1:5433/opspilot
API_PORT=3001
LLM_PROVIDER=gemini
GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.8-flash
```

- [ ] **Step 4: Add Postgres to `docker-compose.yml`**

Image `postgres:18`, port `127.0.0.1:5433:5432`, health check `pg_isready -U opspilot -d opspilot`. Password is `${POSTGRES_PASSWORD:-opspilot_dev}`. Mount the named volume at `/var/lib/postgresql`: version 18 images moved the data directory, and the older `/var/lib/postgresql/data` mount fails.

- [ ] **Step 5: Verify**

Run: `docker compose up -d --wait postgres`, then `docker compose exec postgres psql -U opspilot -d opspilot -tAc "show server_version"`
Expected: a version starting with `18.`
Run: `docker compose restart postgres` and repeat the query. Expected: the same result.

- [ ] **Step 6: Commit**

```bash
git add .
git status --short   # confirm no .env file is staged
git commit -m "chore: set up repository and local postgres"
```

---

### Task 2: API health and readiness

**Files:**
- Create: `apps/api/package.json`, `tsconfig.json`, `nest-cli.json`, `vitest.config.ts`, `eslint.config.js`
- Create: `apps/api/src/config.ts`, `src/database/database.module.ts`, `src/health/health.controller.ts`, `src/app.module.ts`, `src/main.ts`
- Test: `apps/api/test/config.test.ts`, `apps/api/test/health.test.ts`

**Interfaces:**
- Consumes: the host database URL from Task 1.
- Produces:
  - `interface AppConfig { port: number; databaseUrl: string }`
  - `loadConfig(env: NodeJS.ProcessEnv): AppConfig`
  - `AppModule.register(config: AppConfig): DynamicModule`
  - injection token `PG_POOL`, providing a `pg.Pool`
  - `GET /health` and `GET /ready`
  - package scripts `build`, `start`, `lint`, `typecheck`, `test`

Vitest does not emit the decorator metadata NestJS injection needs, so `vitest.config.ts` uses `unplugin-swc` with `legacyDecorator` and `decoratorMetadata` enabled.

- [ ] **Step 1: Write the failing config tests**

```ts
const url = 'postgresql://u:p@127.0.0.1:5433/db'

test('uses port 3001 by default', () => {
  expect(loadConfig({ DATABASE_URL: url })).toEqual({ port: 3001, databaseUrl: url })
})
test.each([undefined, '', '   '])('rejects a missing DATABASE_URL (%j)', (value) => {
  expect(() => loadConfig({ DATABASE_URL: value })).toThrow('DATABASE_URL is required')
})
test.each(['abc', '0', '70000'])('rejects API_PORT %s', (value) => {
  expect(() => loadConfig({ DATABASE_URL: url, API_PORT: value })).toThrow('API_PORT must be 1-65535')
})
```

- [ ] **Step 2: Write the failing endpoint tests**

A helper `startApp(databaseUrl)` builds the app with `AppModule.register`. `goodUrl` is `process.env.DATABASE_URL`, falling back to the Task 1 host URL. `downUrl` is the same URL on port 1. `badPasswordUrl` uses the password `wrong-secret-123`.

```ts
test('is healthy and ready when the database is up', async () => {
  const app = await startApp(goodUrl)
  await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' })
  await request(app.getHttpServer()).get('/ready').expect(200, { status: 'ready' })
})
test('is healthy but not ready when the database is down', async () => {
  const app = await startApp(downUrl)
  await request(app.getHttpServer()).get('/health').expect(200)
  const started = Date.now()
  await request(app.getHttpServer()).get('/ready').expect(503, { status: 'not_ready' })
  expect(Date.now() - started).toBeLessThan(3000)
})
test('never reveals the password', async () => {
  const output = captureOutput() // records stdout and stderr writes
  const app = await startApp(badPasswordUrl)
  const res = await request(app.getHttpServer()).get('/ready').expect(503)
  expect(res.text + output.text()).not.toContain('wrong-secret-123')
})
test('survives losing an idle database connection', async () => {
  const app = await startApp(goodUrl)
  app.get(PG_POOL).emit('error', new Error('connection lost'))
  await request(app.getHttpServer()).get('/ready').expect(200)
})
```

- [ ] **Step 3: Run the tests**

Run: `pnpm --filter @opspilot/api test`
Expected: FAIL, because `src/config.ts` and `src/app.module.ts` do not exist.

- [ ] **Step 4: Implement**

- `loadConfig` trims values and throws the exact messages above.
- The pool uses `connectionTimeoutMillis: 2000` and `query_timeout: 2000`, has an `error` listener that logs only the error code, and closes on shutdown.
- `/ready` runs `select 1`. On failure it logs only the error code and returns 503.
- `main.ts` prints the config error message alone and exits 1 when `loadConfig` throws. It enables shutdown hooks and listens on `0.0.0.0`.

- [ ] **Step 5: Verify**

Run: `pnpm --filter @opspilot/api test`, then the same with `lint`, `typecheck` and `build`.
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/api pnpm-lock.yaml
git commit -m "feat(api): add health and readiness endpoints"
```

---

### Task 3: AI engine health and readiness

**Files:**
- Create: `apps/ai-engine/pyproject.toml`, `.python-version` (`3.13`), `uv.lock`
- Create: `apps/ai-engine/app/__init__.py`, `app/config.py`, `app/main.py`
- Test: `apps/ai-engine/tests/test_config.py`, `apps/ai-engine/tests/test_health.py`

**Interfaces:**
- Consumes: the host database URL from Task 1.
- Produces:
  - frozen dataclass `Settings(database_url: str, llm_provider: str, gemini_api_key: str | None, gemini_model: str)`; the key is excluded from `repr`
  - `load_settings(env: Mapping[str, str]) -> Settings`
  - `create_app(settings: Settings) -> FastAPI`
  - `main() -> None`, run with `python -m app.main`, port 8000

- [ ] **Step 1: Write the failing tests**

```python
URL = "postgresql://u:p@127.0.0.1:5433/db"

@pytest.mark.parametrize("env", [{}, {"DATABASE_URL": ""}, {"DATABASE_URL": "  "}])
def test_database_url_is_required(env):
    with pytest.raises(ValueError, match="DATABASE_URL is required"):
        load_settings(env)

def test_blank_gemini_key_is_allowed():
    settings = load_settings({"DATABASE_URL": URL, "GEMINI_API_KEY": ""})
    assert settings.gemini_api_key is None
    assert settings.llm_provider == "gemini"
    assert settings.gemini_model == "gemini-3.8-flash"

def test_secrets_are_not_in_repr():
    settings = load_settings({"DATABASE_URL": URL, "GEMINI_API_KEY": "key-123"})
    assert "key-123" not in repr(settings)
    assert URL not in repr(settings)
```

In `test_health.py`, using `TestClient(create_app(...))` and the same good, down and bad-password URLs as Task 2:

```python
def test_ready_when_database_is_up(good_client):
    assert good_client.get("/health").json() == {"status": "ok"}
    response = good_client.get("/ready")
    assert (response.status_code, response.json()) == (200, {"status": "ready"})

def test_not_ready_when_database_is_down(down_client):
    assert down_client.get("/health").status_code == 200
    started = time.monotonic()
    response = down_client.get("/ready")
    assert (response.status_code, response.json()) == (503, {"status": "not_ready"})
    assert time.monotonic() - started < 3

def test_password_is_never_revealed(bad_password_client, caplog, capfd):
    response = bad_password_client.get("/ready")
    captured = capfd.readouterr()
    assert response.status_code == 503
    assert "wrong-secret-123" not in response.text + caplog.text + captured.out + captured.err

def test_no_other_public_routes(good_client):
    assert good_client.get("/docs").status_code == 404
    assert good_client.get("/openapi.json").status_code == 404
```

- [ ] **Step 2: Run the tests**

Run in `apps/ai-engine`: `uv run pytest`
Expected: FAIL with an import error for `app.config`.

- [ ] **Step 3: Implement**

- `/ready` is a plain `def` route that opens one psycopg connection with `connect_timeout=2` and runs `select 1`. A sync route avoids psycopg's async incompatibility with the default Windows event loop.
- On failure, log only the exception class name.
- Create FastAPI with `docs_url=None, redoc_url=None, openapi_url=None`.
- `main()` prints the settings error alone and exits 1 when `load_settings` raises.

- [ ] **Step 4: Verify**

Run: `uv run pytest`, `uv run ruff check .`, `uv run ruff format --check .`, `uv run mypy app`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add apps/ai-engine
git commit -m "feat(ai-engine): add health and readiness endpoints"
```

---

### Task 4: Run everything together

**Files:**
- Create: `apps/api/Dockerfile`, `apps/ai-engine/Dockerfile`, `.dockerignore`, `apps/ai-engine/.dockerignore`, `scripts/smoke.mjs`, `.github/workflows/ci.yml`, `README.md`
- Modify: `docker-compose.yml`, `package.json`, `docs/TRACKER.md`

**Interfaces:**
- Consumes: both apps' `/health` and `/ready`, and the container database URL from Task 1.
- Produces: root commands `pnpm stack:up`, `pnpm stack:down`, `pnpm smoke` and `pnpm check`, which later phases extend.

- [ ] **Step 1: Write `scripts/smoke.mjs`**

With no dependencies, it requests `/health` and `/ready` on `http://127.0.0.1:3001` and `http://127.0.0.1:8000`, each with a 5-second timeout. It prints one `PASS` or `FAIL` line per check and exits 1 if any fail.

- [ ] **Step 2: Run it with the apps stopped**

Run: `node scripts/smoke.mjs`
Expected: four `FAIL` lines and exit code 1.

- [ ] **Step 3: Add the containers**

- Multi-stage Dockerfiles from `node:26-bookworm-slim` and `python:3.13-slim-bookworm`, installing from the committed lockfiles and running as a non-root user.
- The API builds from the repo root; the AI engine builds from `apps/ai-engine`. Both ignore files exclude `.env*`, `node_modules`, `.venv` and `.git`.
- Compose services `api` and `ai-engine` wait for Postgres to be healthy, use the container database URL, bind to `127.0.0.1`, and have health checks on `/health`.
- `ai-engine` receives `GEMINI_API_KEY: ${GEMINI_API_KEY:-}`, so a missing value stays blank.

- [ ] **Step 4: Add root commands**

- `stack:up`: `docker compose up -d --build --wait`
- `stack:down`: `docker compose down` (keeps the data volume)
- `smoke`: `node scripts/smoke.mjs`
- `check`: API lint, typecheck and tests, then AI engine ruff, mypy and pytest

- [ ] **Step 5: Verify the phase goal**

Run: `pnpm stack:up`, then `pnpm smoke`
Expected: four `PASS` lines and exit code 0, with no `.env` file present.

Run: `docker compose stop postgres`, then `pnpm smoke`
Expected: both `/health` checks pass, both `/ready` checks fail, and `docker compose ps` shows both apps still running.

Run: `docker compose start postgres`, wait until it is healthy, then `pnpm smoke`
Expected: four `PASS` lines without restarting the apps.

Run: `pnpm check`
Expected: all pass.

- [ ] **Step 6: Add CI and the README**

The workflow runs on pushes and pull requests with a `postgres:18` service on port 5433. It installs with frozen lockfiles and runs the same commands as `pnpm check`. It has `contents: read` permission only. The README covers prerequisites, the four root commands, ports, and where the tracker is.

- [ ] **Step 7: Mark the phase**

In `docs/TRACKER.md`, set Phase 1 to 🟢, update the progress count and "Now" line, and add a log row with the date and the smoke and check results. Do this only if Step 5 passed. CI has not run until the repo is pushed to GitHub, so the log says so.

- [ ] **Step 8: Commit**

```bash
git add .
git status --short   # confirm no .env file is staged
git commit -m "feat: run the full stack in docker with a smoke test"
```
