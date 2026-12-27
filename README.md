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
| `pnpm stack:up` | Build and start everything in Docker |
| `pnpm smoke` | Check that the running apps answer and can reach the database |
| `pnpm check` | Run linting, type checks and tests. Needs Postgres running |
| `pnpm stack:down` | Stop everything and keep the data |

Before the first `pnpm check`, run `pnpm install`.

## Ports (this computer only)

| Service | Port |
|---|---|
| API | 3001 |
| AI engine | 8000 |
| Postgres | 5434 |

Every app has `/health` (it is running) and `/ready` (it can reach the database).

## Settings

The defaults work without any setup. To change a setting, copy `.env.example` to `.env`, edit it, and run `pnpm stack:up` again. Git ignores `.env`.

- `GEMINI_API_KEY` can stay blank until Phase 11.
- Choose `POSTGRES_PASSWORD` before the first start, using only letters, numbers, `-` and `_`. Changing it later in `.env` does not change it in the database, so the apps would stop connecting.
- `pnpm check` does not read `.env`. If you changed the password, set `DATABASE_URL` in your terminal first, for example `postgresql://opspilot:<password>@127.0.0.1:5434/opspilot`.
