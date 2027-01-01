# OpsPilot

AI-assisted incident investigation. Progress is in [docs/TRACKER.md](docs/TRACKER.md), and the design is in [docs/superpowers/specs](docs/superpowers/specs).

## You need

- Docker Desktop, running
- Node 26 (`fnm install 26`, then `fnm use 26` in this folder)
- pnpm 12
- uv, which installs Python 3.13 for you
- [Ollama](https://ollama.com/download), running, with the AI model: `ollama pull qwen3.5:4b`. It downloads about 3.3 GB and needs about 5 GB of graphics memory while it works. Without it, use the [fake model](#settings)

On Linux, Ollama listens only on the computer's own address, which containers cannot reach. Set `OLLAMA_HOST` for the Ollama service to the address of Docker's bridge, usually `172.17.0.1`. The `ollama` command then needs the same address: `OLLAMA_HOST=172.17.0.1 ollama pull qwen3.5:4b`. Do not use `0.0.0.0` without a firewall: anyone on your network could then use your Ollama, because it has no password.

## Commands

| Command | What it does |
|---|---|
| `pnpm stack:up` | Build everything, set up the database and start the apps in Docker |
| `pnpm smoke` | Check that the running apps answer and can reach the database |
| `pnpm smoke:ingest` | Send test data with fake secrets, check that it is stored correctly and once, that no secret is, and that the limit per minute works, then remove it |
| `pnpm smoke:login` | Check sign-in, roles, invites and password resets with test accounts, then remove them |
| `pnpm smoke:incidents` | Take a test incident from its creation to its end, check the report, the audit log and that another organization sees nothing, then remove it |
| `pnpm smoke:simulator` | Load all seven simulated incidents, check that they are stored completely and give no answer away, then remove them |
| `pnpm smoke:jobs` | Kill and stop the AI engine in the middle of test investigations, cancel others, check that none is lost, then remove them. Takes about a minute and a half, in which the AI engine is away a few times. Other investigations go on afterwards |
| `pnpm smoke:agent` | Investigate three simulated incidents, check that every cause rests on evidence that changed and that the limits hold, then remove them. Takes about a minute |
| `pnpm smoke:ui` | Use the web app in Chromium and Firefox as an admin and a viewer, investigate a simulated incident, review the report, check every page for accessibility and on a phone's width, then remove what it created. Takes about a minute and a half. Download the browsers once with `pnpm exec playwright install chromium firefox` |
| `pnpm demo` | Send an incident's telemetry, have it investigated, print and check the report, then remove it. See [Demo](#demo) |
| `pnpm simulate` | List realistic incidents, or load one to look at. See [Simulate an incident](#simulate-an-incident) |
| `pnpm check` | Run linting, type checks and tests, then the speed tests on their own. Starts its own test database in Docker |
| `pnpm speed` | Check that scrubbing stays fast on hostile input. Takes about a minute and a half |
| `pnpm db:test` | Recreate the test databases, for running one app's tests on its own |
| `pnpm operator` | Create an organization or a credential (see [Sending telemetry](docs/sending-telemetry.md#create-a-credential)), invite its first admin or reset a password (see [Sign in](#sign-in)), or create an incident, start an investigation and show its report (see [Investigate an incident](#investigate-an-incident)) |
| `pnpm stack:down` | Stop everything and keep the data |

Before the first `pnpm check`, run `pnpm install`.

## Demo

With the stack running, `pnpm demo` tells the story of a payment service: 30 quiet minutes, then 30 minutes in which its connection pool fills up, requests get slow and errors appear. It takes about half a minute, and a little longer the first time, while Ollama loads the model.

**A real AI model writes the report, and it can be wrong.** The first line names the model. It is a small one: it can miss the cause, or misread the evidence. Rules in code drop a cause whose evidence was the same before the incident, and limit how strong one may be called, but they cannot tell whether it is right. Treat each hypothesis as a suggestion, and check it against the evidence it cites. The evidence itself does not come from the model: it is counted from the stored logs, metrics and deployments.

With `LLM_PROVIDER=fake` ([Settings](#settings)), the report starts with `TEST OUTPUT` and says nothing about the incident. The fake never reads the evidence, and cites everything it is given.

- `Supports` and `Contradicts` list the evidence that a hypothesis cites. `91 x "...", 0 before` means 91 matching logs in the incident's window, and none in the equally long period before it. `#` stands for any number.
- `about the same as before` marks evidence that did not change, so it cannot carry a cause. `outside its earlier range from 10:05` is when a metric left the range it had before. A single value outside does not count, unless it is the most extreme one.
- `Timeline` has what changed, and the deployments, by time.
- `Evidence` gives the ID of each item and of a few of the stored records behind it.
- Each `PASS` or `FAIL` line is a check, most of them on what is in the database. The command exits with 1 if any fails.

`pnpm demo --keep` leaves the organization with the story in place, and prints the commands that show its report again and remove it.

If the investigation fails, the last lines say why:

| Message | What to do |
|---|---|
| The AI model could not be reached | Start Ollama. On Linux, also check [`OLLAMA_HOST`](#you-need) |
| The AI model is not downloaded in Ollama | `ollama pull qwen3.5:4b`, or the model in your `OLLAMA_MODEL` |
| The AI model reported an error | Look at Ollama's own log. Often there is too little free memory |

If the AI engine does not start, `docker compose logs ai-engine` says why. An older `.env` may still say `LLM_PROVIDER=gemini`, which no longer exists: remove that line.

## Simulate an incident

With the stack running, `pnpm simulate` lists seven incidents. Load one by its ID, or all of them:

```bash
pnpm simulate INC-003
pnpm simulate all
```

Each has a quiet half hour and then half an hour of trouble, up to now. It is sent through the public API, as a real application would do it. For each incident, the command prints how to start its investigation.

- **The data stays** until you remove it. Without more options, it goes into a new organization, and the last lines are the command that removes it.
- `--organization <organization ID>` loads into an organization that exists already, for example one that you can [sign in](#sign-in) to. There is no command that removes only the simulated data from it.
- Each load gets an environment of its own, such as `production-3fa2c1`, so it mixes neither with another one nor with real telemetry.
- What caused each incident is in [expected.json](apps/ai-engine/evaluation/expected.json). Nothing in the telemetry says it in those words.

In INC-003 and INC-004, the cause is in another service. Loading them also declares that the incident's service calls it, so that an investigation [may look there](#connect-services).

## Sign in

People join an organization with an invite. Each has a role there: a `viewer` reads, an `engineer` also works on incidents, and an `admin` also manages members, services and credentials.

With the stack running, open **http://localhost:3000**. Use `localhost` and not `127.0.0.1`, because the API accepts changes only from that address. Chrome, Edge and Firefox work. **Safari does not**: it keeps the session only with `https`, which arrives in Phase 15.

Everything below also works through the API, with the requests shown. They are for Bash; on Windows, use Git Bash.

### Invite the first admin

Create an [organization](docs/sending-telemetry.md#create-a-credential), then invite its admin. This prints the token once, and works in PowerShell too:

```bash
pnpm operator invite-admin --organization <organization ID> --email ada@example.com
```

Put the token behind `http://localhost:3000/invite#` and give that link only to that person: OpsPilot sends no email, so whoever uses it first owns the account. It works once, within 72 hours. A new invite for the same email replaces it.

The same command helps an organization that has lost its admins, but only with an email that is not a member yet. If the new admin should be somebody who is already a member, invite another address first. Whoever joins with it can then [promote that member](#invite-others-and-reset-a-password).

### Accept an invite and sign in

In the browser, open the link and choose a name and a password. Afterwards, sign in at http://localhost:3000. With the API:

`Origin` must be the `WEB_ORIGIN` [setting](#settings), or the API refuses every change. The session is kept in the file `cookies.txt`. It is as good as a password, so delete it when you are done.

```bash
API=http://127.0.0.1:3001/v1
ORIGIN=http://localhost:3000
```

```bash
read -rs TOKEN   # paste the token and press Enter
```

```bash
read -rs PASSWORD   # 12 to 128 characters, here without " and \
```

```bash
curl -c cookies.txt "$API/invites/$TOKEN/accept" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data @- <<<"{ \"name\": \"Ada\", \"password\": \"$PASSWORD\" }"
```

That also signs you in. An email that already has an account must sign in to it first, then accept with `-b cookies.txt` and the body `{}`. To sign in later:

```bash
curl -c cookies.txt "$API/auth/login" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data @- <<<"{ \"email\": \"ada@example.com\", \"password\": \"$PASSWORD\" }"
curl -b cookies.txt "$API/auth/me"
```

A session ends after 12 hours without use, and after 7 days in any case. After 10 attempts for one email in 15 minutes, the API answers `429` and says in `Retry-After` how many seconds to wait. If too many people sign in at the same moment, it answers `503`, also with `Retry-After`. That uses up no attempt.

### Invite others and reset a password

As an admin, open **Members**. There you invite people, change roles, remove members and make reset links. Each link is shown once. Everybody changes their own password under their name, at the top right, which signs out their other browsers.

With the API, invite a colleague, and list the members with their IDs:

```bash
curl -b cookies.txt "$API/invites" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "email": "grace@example.com", "role": "engineer" }'
curl -b cookies.txt "$API/members"
```

To change a member's role, for example to make them an admin:

```bash
curl -b cookies.txt -X PATCH "$API/members/<member ID>" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "role": "admin" }'
```

If a member forgot the password, create a reset token for their member ID:

```bash
curl -b cookies.txt -X POST "$API/members/<member ID>/password-reset" -H "Origin: $ORIGIN"
```

The member then chooses a new password with it, which signs them out everywhere. This needs `API` and `ORIGIN` in their shell, set [as above](#accept-an-invite-and-sign-in). `TOKEN` and `PASSWORD` must be read again, because this is another token and a new password:

```bash
read -rs TOKEN   # paste the reset token and press Enter
```

```bash
read -rs PASSWORD   # the new password, with the same rules
```

```bash
curl "$API/password-resets/$TOKEN" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data @- <<<"{ \"password\": \"$PASSWORD\" }"
```

- **Hand over the token, never a password that you set yourself.** Whoever knows a password can use it wherever that account is a member, now or later. If an admin made your reset link, no one else knows the password that you choose with it.
- A reset token works once, within 24 hours, and only while the admin who made it is still an admin.
- An admin cannot reset a member who is also in another organization. The operator can, after making sure who is asking: `pnpm operator reset-password --email grace@example.com` prints the token, which goes behind `http://localhost:3000/reset#`.
- A removed member keeps the account. If they are invited again but forgot the password, they need that operator command first, because accepting the invite requires signing in.

## Investigate an incident

The service must have [a credential](docs/sending-telemetry.md#create-a-credential) and have sent its logs and metrics. The AI model writes the report, and it can be wrong, as the [demo](#demo) explains.

### In the browser

An engineer or an admin does all of this. A viewer can read it.

1. Under **Incidents**, create an incident: choose the service, its environment and the time of the trouble.
2. Open it and choose **Investigate**. The page shows each step while the AI engine works, which takes about a minute. You can leave the page and come back, or cancel.
3. Read the report. Each explanation says how strong its evidence is, and what supports and contradicts it. A label such as **E1** opens that evidence, with an example and what was searched.
4. Under each explanation, choose **Accept**, **Reject** or **Mark as confirmed cause**, with a note if you like. A review cannot be removed, but a newer one replaces it.
5. If a question is still open, choose **Follow up** and say where to look. The new investigation knows the earlier explanations and reviews.
6. On the incident, comment, and then resolve and close it.

"No cause found" is a valid result. The report then says what is not known. The rules behind all this are the same as for the API, and are explained below.

### With the API

The rest of this section is for scripts. The requests are for Bash; on Windows, use Git Bash. First [sign in](#accept-an-invite-and-sign-in), which puts the session in `cookies.txt` and sets `API` and `ORIGIN`.

### Connect services

The cause is often in a service that yours calls. An admin declares which ones it calls, and an investigation then also looks at their logs, metrics and deployments, and at those of the services that call it. It looks no further than that:

```bash
curl -X PUT -b cookies.txt "$API/services/<service ID>/dependencies" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "dependsOn": ["<ID of a service that it calls>"] }'
```

- The list replaces the earlier one. An empty list removes all.
- Each service is read in the environment that has the same name as the incident's. Without one, the report says that it could not be checked.

### Create the incident

List the services. Each has its environments, and you need the ID of the one that has the problem:

```bash
curl -b cookies.txt "$API/services"
```

Create the incident. The answer has its `id`, and a `number` that counts up from 1 in your organization:

```bash
curl -b cookies.txt "$API/incidents" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "environmentId": "<environment ID>", "title": "Payments are slow", "severity": "sev2", "from": "2026-12-28T10:00:00Z", "to": "2026-12-28T10:30:00Z" }'
```

- `from` and `to` are the window to investigate. A time needs a zone: `Z` for UTC, or an offset such as `2026-12-28T12:00:00+02:00`.
- The window is at most 6 hours long and must have ended. For an ongoing incident, use the current time as `to`.
- The window is compared with the baseline, the equally long period just before it. In the example, that is 09:30 to 10:00.
- `severity` is `sev1`, `sev2`, `sev3` or `sev4`.
- The window, the service and the environment cannot change later. Create a new incident instead.

### Investigate it and read the report

Start an investigation. The answer has its `id`, which is not the incident's:

```bash
curl -b cookies.txt "$API/incidents/<incident ID>/investigations" -H "Origin: $ORIGIN" \
  -H "Content-Type: application/json" -H "Idempotency-Key: payments-1" --data '{}'
```

`Idempotency-Key` is a text of your choice, with 1 to 200 visible ASCII characters and no spaces. If you send the same request again, for example after a timeout, the same key gives you the same investigation and starts no second one. Use a new key for each new investigation.

Ask for its status until it is `completed`, `inconclusive`, `failed` or `cancelled`. `inconclusive` means that the evidence does not clearly support a cause: the report has no hypothesis, or only weak ones. A failed investigation has no report, and `errorCode` says why:

```bash
curl -b cookies.txt "$API/investigations/<investigation ID>"
```

After most failures, the investigation is tried again by itself, 5 and then 20 seconds later. In between it is `queued` again, and `errorCode` says why the last attempt failed. It becomes `failed` after the third attempt, or at once if another attempt would not help: when the model is not downloaded, or when it took too long: 5 minutes for the model's answer, or 8 for everything.

At most two investigations of an organization run at the same time. The others wait as `queued`.

An engineer or admin can cancel one that has not ended. It takes effect at once, and nothing of it is saved. The incident stays as it is:

```bash
curl -b cookies.txt "$API/investigations/<investigation ID>/cancel" -H "Origin: $ORIGIN" \
  -H "Content-Type: application/json" --data '{}'
```

See what it has done so far, also while it runs. Each step names the check and the service, and how much new evidence it found:

```bash
curl -b cookies.txt "$API/investigations/<investigation ID>/steps"
```

An investigation first looks at the incident's service, and at the metrics of up to three services that it calls. The model then chooses further checks, writes its explanations, and looks for what could disprove them. It has at most 20 checks, 12 calls of the model and 100,000 tokens. After 3 minutes it starts nothing more than the report. When it reaches a limit, `dataGaps` says so.

Read the report. Each hypothesis names the evidence for and against it by its label, such as `E1`. The list `evidence` has the ID for each label, which opens it:

```bash
curl -b cookies.txt "$API/investigations/<investigation ID>/report"
curl -b cookies.txt "$API/investigations/<investigation ID>/evidence/<evidence ID>"
```

Code limits the `strength` of a hypothesis, whatever the model says:

- It is dropped if all its supporting evidence was the same before the incident, or if it cites evidence wrongly: something that does not exist, or one item twice. `dataGaps` says how many were dropped.
- It is at most `moderate` with one kind of evidence (logs, metrics or deployments), or if the service sent nothing before the window, because then nothing can be compared.
- It is `weak` if only a deployment supports it, or if it blames a deployment for something that began more than 5 minutes earlier.

"The same before" means the half hour before a half-hour window. A daily peak can therefore look like a change.

### Follow up

When a report leaves a question open, start another investigation of the same incident that knows the earlier one. It gets the earlier hypotheses, what people [decided](#review-comment-and-close) about them, and your note, which can have up to 500 characters:

```bash
curl -b cookies.txt "$API/incidents/<incident ID>/investigations" -H "Origin: $ORIGIN" \
  -H "Content-Type: application/json" -H "Idempotency-Key: payments-2" \
  --data '{ "parentInvestigationId": "<investigation ID>", "note": "Look at the cache" }'
```

The earlier one must be `completed` or `inconclusive`. The note says where to look, and changes neither the limits nor which services are read.

### Review, comment and close

Say what you think of a hypothesis: `accepted`, `rejected` or `confirmed`. The `note` is optional. The report shows every review, the newest first:

```bash
curl -b cookies.txt "$API/hypotheses/<hypothesis ID>/reviews" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "decision": "accepted", "note": "The pool was too small" }'
```

Comment on the incident:

```bash
curl -b cookies.txt "$API/incidents/<incident ID>/comments" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "body": "We doubled the size of the pool" }'
```

Set it to `resolved`, and then in the same way to `closed`:

```bash
curl -b cookies.txt -X PATCH "$API/incidents/<incident ID>" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "status": "resolved" }'
```

A closed incident still takes comments and reviews. For any other change, first set it to `open` again.

The timeline shows what happened to the incident. An admin can also read the audit log, which has every change in the organization:

```bash
curl -b cookies.txt "$API/incidents/<incident ID>/timeline"
curl -b cookies.txt "$API/audit-events"
```

Titles, comments and notes are scrubbed before they are stored, more gently than [telemetry](docs/sending-telemetry.md#what-scrubbing-removes):

- **Removed:** passwords, keys, tokens, connection strings, email addresses and card numbers, as in telemetry.
- **Links stay,** with numbers, IDs, dates and commit hashes. Removed from them are a user name and password, long mixed runs of letters and digits (this breaks links to Teams meetings and chats, and to Google Docs), and the values of parameters such as `code`, `key` or `signature`. Of a webhook link for Slack, Teams, Discord or Zapier, only the start stays. If it is not certain that a link holds a password, `[redacted:credentials]@` replaces everything up to the `@`, sometimes with the host.
- **A pasted SQL query stays,** but its values in single quotes become `[redacted:value]`. So do values in double quotes directly after a comparison such as `=` or `LIKE`. Sometimes the rest of the line after the query or a value goes too, or a word in quotes that only looks like a value.

These are still stored:

- **In a query:** a name or phone number without quotes, in curly quotes, before the first statement, in double quotes elsewhere, as in `VALUES ("Ada")`, or in the words after a query in quotes. A part of a query, such as `where name = 'Ada'` alone, is not recognized as SQL.
- **In commands and links:** a password in `curl -u bob:hunter2` or `mysql -phunter2`, a short code in the path of a link, and parameters with a name that says nothing, such as `?p=`.
- **In JSON:** the values of `{"key":"..."}` and `{"code":"..."}`. Names such as `password` and `token` are recognized.

Leave passwords and personal data out: scrubbing cannot catch everything, and a comment cannot be edited or deleted.

Delete `cookies.txt` when you are done.

### With the operator command

Whoever runs OpsPilot can also create an incident, investigate it and read the report without an account. These commands work in Bash and PowerShell, with the stack running. The rules for the window and the severity are the same.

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

`--wait` waits up to three minutes for the investigation to finish. Without it, the command shows the current state.

If the AI engine is stopped during an investigation, it gives the investigation back, and goes on with it after the next start. If it is killed or loses its connection, the investigation stays `running` for up to a minute, and is then started again. Each time it begins from the start. If its third attempt ends this way, it is `failed`.

## Ports (this computer only)

| Service | Port |
|---|---|
| Web app | 3000 |
| API | 3001 |
| AI engine | 8000 |
| Postgres | 5434 |
| Test Postgres | 5435 |

The API and the AI engine have `/health` (it is running) and `/ready` (it can reach the database).

## Settings

The defaults work without any setup. To change a setting, copy `.env.example` to `.env`, edit it, and run `pnpm stack:up` again. Git ignores `.env`.

- `LLM_PROVIDER` is `ollama` by default. `fake` needs no model and writes test output.
- `OLLAMA_MODEL` is `qwen3.5:4b` by default. Download another model with `ollama pull` before you use it. Ollama's cloud models are refused, because Ollama would send your telemetry to its own servers.
- `OLLAMA_BASE_URL` is `http://host.docker.internal:11434` by default: Ollama on this computer, as seen from a container. **Telemetry is sent to this address and to no other AI service**, so it stays on the computer that runs Ollama. Use only a computer that you trust with it, and `https` if it is not this one.
- `WEB_ORIGIN` is `http://localhost:3000` by default. It is where people open the web app: scheme, host and port, without a path. The API accepts changes from people only with exactly this `Origin`.
- `APP_MODE` is `development` by default. In `production`, the AI engine refuses to start with the fake model.
- `TELEMETRY_RETENTION_DAYS` is `14` by default, from 2 to 90. Logs, metrics and deployments are removed when their day (in UTC) ended that many days ago. **Lowering it permanently deletes everything older, within an hour of `pnpm stack:up`.** Raising it brings nothing back. Incidents, evidence and reports stay.
- `INGESTION_RECORDS_PER_MINUTE` is `6000` by default, from 500 to 1000000. It is how many telemetry records one credential may send in a minute.
- Passwords may use only letters, numbers, `-` and `_`. The defaults are for development, so real deployments must set their own.
- `POSTGRES_PASSWORD` is for the database admin, which only the setup step uses. Choose it before the first start. Changing it later in `.env` does not change it in the database, so setup would fail: apps that need recreating would not start, and others would keep running as before.
- `MIGRATOR_DB_PASSWORD`, `API_DB_PASSWORD` and `WORKER_DB_PASSWORD` are for the roles that run migrations, the API and the AI engine. To change one, edit `.env` and run `pnpm stack:up`.

## Database

`pnpm stack:up` runs a setup step before the apps start. It creates the roles and applies new migrations. The apps connect as roles that see one organization's rows at a time. If setup fails, apps that need recreating do not start, others keep running as before, and `docker compose logs db-setup` says why.

To add a table, follow [apps/api/migrations/README.md](apps/api/migrations/README.md).
