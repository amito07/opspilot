# OpsPilot

AI-assisted incident investigation. Progress is in [docs/TRACKER.md](docs/TRACKER.md), and the design is in [docs/superpowers/specs](docs/superpowers/specs).

## You need

- Docker Desktop, running
- Node 26 (`fnm install 26`, then `fnm use 26` in this folder)
- pnpm 12
- uv, which installs Python 3.13 for you

## Commands

| Command | What it does |
|---|---|
| `pnpm stack:up` | Build everything, set up the database and start the apps in Docker |
| `pnpm smoke` | Check that the running apps answer and can reach the database |
| `pnpm smoke:ingest` | Send test data with fake secrets, check that it is stored correctly and that no secret is, then remove it |
| `pnpm check` | Run linting, type checks and tests. Starts its own test database in Docker |
| `pnpm db:test` | Recreate the test databases, for running one app's tests on its own |
| `pnpm operator` | Create an organization or a credential. See [Sending telemetry](docs/sending-telemetry.md) |
| `pnpm stack:down` | Stop everything and keep the data |

Before the first `pnpm check`, run `pnpm install`.

## Ports (this computer only)

| Service | Port |
|---|---|
| API | 3001 |
| AI engine | 8000 |
| Postgres | 5434 |
| Test Postgres | 5435 |

Every app has `/health` (it is running) and `/ready` (it can reach the database).

## Settings

The defaults work without any setup. To change a setting, copy `.env.example` to `.env`, edit it, and run `pnpm stack:up` again. Git ignores `.env`.

- `GEMINI_API_KEY` can stay blank until Phase 11.
- Passwords may use only letters, numbers, `-` and `_`. The defaults are for development, so real deployments must set their own.
- `POSTGRES_PASSWORD` is for the database admin, which only the setup step uses. Choose it before the first start. Changing it later in `.env` does not change it in the database, so setup would fail: apps that need recreating would not start, and others would keep running as before.
- `MIGRATOR_DB_PASSWORD`, `API_DB_PASSWORD` and `WORKER_DB_PASSWORD` are for the roles that run migrations, the API and the AI engine. To change one, edit `.env` and run `pnpm stack:up`.

## Database

`pnpm stack:up` runs a setup step before the apps start. It creates the roles and applies new migrations. The apps connect as roles that see one organization's rows at a time. If setup fails, apps that need recreating do not start, others keep running as before, and `docker compose logs db-setup` says why.

To add a table, follow [apps/api/migrations/README.md](apps/api/migrations/README.md).
