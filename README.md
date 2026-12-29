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
| `pnpm demo` | Send an incident's telemetry, have it investigated, print and check the report, then remove it. See [Demo](#demo) |
| `pnpm check` | Run linting, type checks and tests. Starts its own test database in Docker |
| `pnpm db:test` | Recreate the test databases, for running one app's tests on its own |
| `pnpm operator` | Create an organization or a credential (see [Sending telemetry](docs/sending-telemetry.md#create-a-credential)), or create an incident, start an investigation and show its report (see [Investigate an incident](#investigate-an-incident)) |
| `pnpm stack:down` | Stop everything and keep the data |

Before the first `pnpm check`, run `pnpm install`.

## Demo

With the stack running, `pnpm demo` tells the story of a payment service: 30 quiet minutes, then 30 minutes in which its connection pool fills up, requests get slow and errors appear. It takes about half a minute.

**The report says nothing about a real incident.** The default model is a fake that never reads the evidence: it cites everything it is given, harmless warnings included. That is why the report starts with `TEST OUTPUT`. The evidence itself is real: it is counted from the stored logs and metrics.

- `Supports` and `Contradicts` list the evidence that a hypothesis cites. `91 x "...", 0 before` means 91 matching logs in the incident's window, and none in the equally long period before it. `#` stands for any number.
- `Evidence` gives the ID of each item and of a few of the stored records behind it.
- Each `PASS` or `FAIL` line is a check, most of them on what is in the database. The command exits with 1 if any fails.

`pnpm demo --keep` leaves the organization with the story in place, and prints the commands that show its report again and remove it.

If you have an older `.env` that says `LLM_PROVIDER=gemini`, the investigation fails. Change it to `LLM_PROVIDER=fake` and run `pnpm stack:up`.

## Investigate an incident

These commands work in Bash and PowerShell, with the stack running. The service must have [a credential](docs/sending-telemetry.md#create-a-credential) and have sent its logs and metrics. For now the report is test output, as in the [demo](#demo).

Create the incident. This prints its ID:

```bash
pnpm operator create-incident --organization <organization ID> --service payment-service --environment production --title "Payments are slow" --severity sev2 --from 2026-12-28T10:00:00Z --to 2026-12-28T10:30:00Z
```

Start an investigation. This prints its ID, which is not the incident's:

```bash
pnpm operator start-investigation --organization <organization ID> --incident <incident ID>
```

Show the report:

```bash
pnpm operator show-report --organization <organization ID> --investigation <investigation ID> --wait
```

- `--from` and `--to` are the window to investigate. A time needs a zone: `Z` for UTC, or an offset such as `2026-12-28T12:00:00+02:00`.
- The window is at most 6 hours long and must have ended. For an ongoing incident, use the current time as `--to`.
- The window is compared with the baseline, the equally long period just before it. In the example, that is 09:30 to 10:00.
- `--severity` is `sev1`, `sev2`, `sev3` or `sev4`.
- `--wait` waits up to a minute for the investigation to finish. Without it, the command shows the current state.

If the AI engine is killed during an investigation, that investigation stays `running` until Phase 9 adds recovery. Start a new one for the same incident.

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

- `LLM_PROVIDER` is `fake` by default. `gemini` arrives in Phase 11: until then, every investigation fails with it, and `GEMINI_API_KEY` has no effect.
- `APP_MODE` is `development` by default. In `production`, the AI engine refuses to start with the fake model.
- Passwords may use only letters, numbers, `-` and `_`. The defaults are for development, so real deployments must set their own.
- `POSTGRES_PASSWORD` is for the database admin, which only the setup step uses. Choose it before the first start. Changing it later in `.env` does not change it in the database, so setup would fail: apps that need recreating would not start, and others would keep running as before.
- `MIGRATOR_DB_PASSWORD`, `API_DB_PASSWORD` and `WORKER_DB_PASSWORD` are for the roles that run migrations, the API and the AI engine. To change one, edit `.env` and run `pnpm stack:up`.

## Database

`pnpm stack:up` runs a setup step before the apps start. It creates the roles and applies new migrations. The apps connect as roles that see one organization's rows at a time. If setup fails, apps that need recreating do not start, others keep running as before, and `docker compose logs db-setup` says why.

To add a table, follow [apps/api/migrations/README.md](apps/api/migrations/README.md).
