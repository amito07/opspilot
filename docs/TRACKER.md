# OpsPilot MVP Tracker

**Now:** Phase 13 (UI part 2) is done. Next is the plan of Phase 14 (AI evaluation), which needs approval.
**Progress:** 13 of 15 phases done

🟢 done | 🟡 in progress | ⬜ not started | 🔴 blocked

A phase turns 🟢 only when its "Done when" check has been run and passed. The date and proof go in the log below. Work on the next phase starts after that.

| # | Phase | Goal | Done when | Status |
|---|---|---|---|---|
| 1 | Project skeleton | API, AI worker and database run together | One command starts all three in Docker and the smoke test passes | 🟢 |
| 2 | Tenant isolation | One organization can never see another's data | Cross-tenant tests pass using the real app database roles | 🟢 |
| 3 | First ingestion | Accept logs and metrics safely | A batch sent with a credential is stored under the right organization, and planted secrets are nowhere in the database or app logs | 🟢 |
| 4 | First investigation | Prove the full path with a fake AI model | One command sends telemetry, creates an incident, runs an investigation and prints a report with evidence links | 🟢 |
| 5 | Login and roles | People sign in with the right permissions | Admin, engineer and viewer tests pass, including invites and safe password resets | 🟢 |
| 6 | Services and incidents | Manage services, credentials and incidents by API | Full create-to-close incident flow passes, with an audit entry for each change | 🟢 |
| 7 | Full ingestion | Handle deployments, limits, duplicates and old data | Tests pass for bad records, repeats, quotas and 14-day cleanup | 🟢 |
| 8 | Simulator | Realistic incidents on demand | All 7 scenarios load through the public API, and no answers leak into the telemetry | 🟢 |
| 9 | Reliable jobs | Investigations survive failures | Tests pass for a killed worker, retries, cancellation and duplicate starts | 🟢 |
| 10 | Investigation agent | A LangGraph agent with controlled tools, evidence rules and budgets | With the fake model, invented evidence is rejected, and scope and budget limits hold | 🟢 |
| 11 | Local model | Investigate with a real AI model on this computer | `pnpm demo` prints a report written by `qwen3.5:4b`; a stopped Ollama or a missing model gives a clear message; telemetry goes only to Ollama | 🟢 |
| 12 | UI part 1 | Login, services and incident screens | A browser test signs in, creates a credential and creates an incident | 🟢 |
| 13 | UI part 2 | Live progress and report review | A browser test goes from incident to an accepted hypothesis | 🟢 |
| 14 | AI evaluation | Measure investigation quality | Every scenario is correct in at least 4 of 5 runs with the local model, with speed recorded | ⬜ |
| 15 | Trial ready | Safe to connect a real application | A backup is restored, the load test meets its targets, a data purge works and the integration guide has been followed end to end | ⬜ |

## Needed from you

| Before phase | What | Status |
|---|---|---|
| 1 | Docker Desktop running | 🟢 |
| 11 | Ollama running, with `qwen3.5:4b` downloaded | 🟢 |
| After 15 | A real application to connect, and a server to run Docker and the model (with a graphics card) | ⬜ |

## Log

| Date | Phase | Result and proof |
|---|---|---|
| 2026-12-27 | 1 | 🟢 Smoke test 4 of 4. Both apps survive a database stop and recover without a restart. 28 tests, lint, types and formatting pass. Independent review done and its 3 important findings fixed. CI is written but has not run, because the repo is not on GitHub yet. |
| 2026-12-28 | 2 | 🟢 Cross-tenant tests pass as the real API and worker roles, and 9 of them fail when protection is switched off on purpose. 180 tests, lint, types and formatting pass. The Phase 1 database was upgraded in place with its data kept, and both running apps use restricted roles. Each task and the whole branch were reviewed independently; every critical and important finding is fixed. CI has still not run. |
| 2026-12-29 | 3 | 🟢 On the running stack, a batch sent with a credential landed under the right organization, and none of 19 planted secrets was in the database, the answers or the container logs (16 of 16 checks). The leak checks fail when a secret is let through on purpose. 774 tests, lint and types pass. A flood of large batches from one organization no longer fails or blocks another's requests. Each task and the whole branch were reviewed independently; every critical and important finding is fixed. CI has still not run. |
| 2026-12-29 | 4 | 🟢 `pnpm demo` on the running stack sends telemetry, creates an incident, investigates it with the fake model and prints a report whose evidence links to stored records (9 of 9 checks, 23 seconds, nothing left behind). It also passes after a database restart without restarting the AI engine, and its checks fail when something is broken on purpose. 1,159 tests, lint and types pass. Each task and the whole branch were reviewed independently; every critical and important finding is fixed. `main` is on GitHub since this day; the CI result has not been checked yet. |
| 2026-12-29 | 5 | 🟢 `pnpm smoke:login` on the running stack invites and signs in people with all three roles in two organizations, checks what each may do, resets a password and refuses the reset of a person who is in both (35 of 35 checks, about 25 seconds, nothing left behind). 1,420 tests, lint and types pass, and the older smoke tests and the demo still do. Each task and the whole branch were reviewed independently; the final review's two important findings, a demotion that could be undone and logins that could slow ingestion, are fixed. |
| 2026-12-30 | 11 | 🟢 `pnpm demo` on the running stack prints a report written by `qwen3.5:4b` (5 of 5 runs pass, 6 to 14 seconds per model call), and all 5 name the exhausted connection pool as the first cause. A wrong Ollama address and a missing model each fail at once with their own sentence, and the fake model still passes. Tests with tracing and a proxy switched on show that telemetry goes only to Ollama, and they fail without the protection. The AI engine's log held none of the demo's messages. 1,461 tests, lint and types pass, and so do the older smoke tests. The whole branch was reviewed independently, with no critical or important finding. |
| 2026-12-31 | 6 | 🟢 `pnpm smoke:incidents` on the running stack goes from a new service to a closed incident with an admin, an engineer and a viewer, and finds exactly one audit entry for each change (37 of 37 checks with the real model and with the fake one, nothing left behind). It fails when an audit entry, the double-click protection or the check for a closed incident is taken out. 1,969 tests, lint and types pass, and so do the older smoke tests and the demo. Each task and the whole branch were reviewed independently. The final review's important finding, that scrubbing cut comments off after an SQL statement, led to a gentler filter for text by people. |
| 2027-01-01 | 7 | 🟢 Tests pass for bad records, repeats, quotas and the 14-day cleanup, and they fail when any of these is taken out on purpose. `pnpm smoke:ingest` on the running stack sends logs, metrics and a deployment, repeats a batch without storing it twice, uses up a credential's limit, and finds none of 22 planted secrets (22 of 22 checks, nothing left behind). 2,301 tests, lint and types pass, and so do the other smoke tests and the demo. The whole branch was reviewed independently. Its three important findings are fixed: cleanup could end an investigation, it could make batches fail while it waited, and the list of forbidden attribute names had gaps. |
| 2027-01-01 | 8 | 🟢 `pnpm smoke:simulator` on the running stack loads all 7 scenarios through the public API, finds each stored completely and alone in its environment, and finds no scenario name or answer in what is stored (12 of 12 checks, about 50 seconds, nothing left behind). Tests fail when a scenario holds its answer, a field that is not stored, or something that gets scrubbed. 2,338 tests, lint and types pass, and so do the other smoke tests and the demo. The whole branch was reviewed independently. Its important finding, that the hidden instruction in INC-007 could pass for the cause, is fixed. |
| 2027-01-01 | 9 | 🟢 `pnpm smoke:jobs` on the running stack kills and stops the AI engine in the middle of an investigation: the killed one completes on its second attempt, the stopped one without losing an attempt, each with one report. Cancelled ones stay without a result, and two starts with one key give one investigation (12 of 12 checks with the real model, about 90 seconds, nothing left behind). Tests fail when a lost lease, the limit per organization, the check before saving, retries, giving back or cancelling is broken on purpose. With a wrong Ollama address, the demo still ends within its minute with the right sentence. 2,374 tests, lint and types pass, and so do the other smoke tests and the demo. The whole branch was reviewed independently, with no critical or important finding. |
| 2027-01-01 | 10 | 🟢 Tests with the fake model show that invented evidence is asked about once more and then left out, and that no limit on services, checks, model calls, tokens or time is passed. They fail when any of these is broken on purpose. `pnpm smoke:agent` on the running stack investigates three scenarios (17 of 17 checks with the real model, 16 of 16 with the fake one, about a minute, nothing left behind): INC-002 has the deployment as evidence, INC-003 has the other service's, and INC-006 is `inconclusive`. 2,637 tests, lint and types pass, and so do the other smoke tests and the demo. The whole branch was reviewed independently. Its two important findings are fixed: one stray measurement could make the right cause look too early for its deployment, and unchanged evidence could push out changed evidence that was found later. |
| 2027-01-01 | 12 | 🟢 `pnpm smoke:ui` on the running stack uses the pages in Chromium and Firefox: an admin opens an invite, creates a service, a credential and, with the keyboard alone, an incident, and a viewer can only read. Every page passes the accessibility check and fits a phone (29 of 29 checks, about half a minute, nothing left behind). Tests fail when any of 12 protections is taken out on purpose, such as the one against double submits. 2,754 tests, lint and types pass, and so do the other smoke tests and the demo, except `pnpm smoke:agent`, which fails in some runs because of the model (see the leftovers of Phase 10). The whole branch was reviewed independently. Its five important findings are fixed: a login before the page was ready put the password into the address, a slow double click changed the status twice, a change could land in another organization after a switch in another tab, Escape could lose a new key, and an edit could undo a colleague's. |
| 2027-01-02 | 13 | 🟢 `pnpm smoke:ui` on the running stack goes from an incident to an accepted explanation in Chromium and Firefox, with the keyboard alone and the real model: start, steps, report, evidence, review with a note. A follow-up is started and cancelled, and a viewer can only read (33 of 33 checks, about a minute and a half, nothing left behind). It also passes with the fake model. Tests fail when any of 8 protections is taken out on purpose, such as the one that keeps text from becoming a link. 2,820 tests, lint and types pass, and so do the other smoke tests and the demo. The first of the last two runs of `pnpm check` failed on a busy computer (see the leftovers). The whole branch was reviewed independently. Its two important findings are fixed: an incident page stayed on "Running" after somebody else had started an investigation, and the login page often did not say that the session had ended. So are its smaller ones. |

## Phase 1 leftovers (minor)

- API logs a database timeout only as `Error`; a clearer label would help.
- CI does not build the Docker images or run the smoke test.
- CI would run twice for a pull request from a branch in this repo.

## Phase 2 leftovers (minor)

None of these exposes another organization's data today.

- Isolation tests: handle a `delete` grant on a table with child rows. Also report `CREATE` on a schema, unenforced foreign keys, `*_id` columns without a foreign key, and every kind of role membership.
- Setup: print a reason when the database host is unreachable, reset role memberships, and stop app roles from being able to hold the setup lock. Test a password change and the failed-migration message.
- When a rollback fails, the API reports that error instead of the original one.
- A `BEGIN` that times out leaves an empty transaction open until the connection is next used.
- One lost-connection test could fail on a very slow machine.

## Phase 3 leftovers (minor)

- Redaction cannot catch everything. The known gaps are listed in `docs/sending-telemetry.md`, and senders must filter at the source.
- Redaction sometimes removes harmless text, for example "delete from cart failed" or "select plan.pdf from the list".
- Before outside customers: the API reads up to 1 MB before it checks the credential, so requests without one need their own limit.
- A slow or unreachable database answers 500. A 503 would tell senders more clearly to try again.
- Add the newest token prefixes to the generated slow-input test. That test measures time and has not run on a CI machine yet.
- The operator command has no test that runs it as a separate program.

## Phase 4 leftovers (minor)

The plan's own list of later work is in its last section. These came up while building.

- Phase 15: the evidence queries have a 10-second limit, and a report now says which one took too long. It could be reached at roughly 1.5 million error logs, or 30,000 very long ones, in the window and the period before it.
- Before a hosted model such as Gemini gets real telemetry: accepted data terms, an AI setting per organization, and scrubbing of every outgoing prompt.
- Phase 15: the data purge must also clear telemetry text kept in evidence and reports. Add counters for waiting jobs and model usage.
- The database owner role, used by the operator command, can see and change every organization's jobs. Its queries on `jobs` must always filter by organization.
- No test covers a value given to `--wait`, for example `--wait=yes`.

## Phase 5 leftovers

The plan's own list of later work is in its last section. These came up while building.

- Before outside customers: whoever has an admin's open session can make a reset link for that admin, and so choose a new password without the current one.
- Before outside customers: an invite link shows the admin who holds it whether that email has an account. Only email delivery closes this.
- Before outside customers: a migration that stops the API role from reopening a replaced invite. No code does that today.
- Only starting an investigation has an `Idempotency-Key`. The forms block a second submit, but an incident or a comment that is sent again after a lost answer is stored twice. The form warns of it.
- Phase 15: a login limit per network address in the reverse proxy. Today there is only the limit per email. The limit on password hashing protects ingestion, but a flood can still block logins, invites and resets.
- Phase 15: the reverse proxy must not log the paths of `/v1/invites/*/accept` and `/v1/password-resets/*`, because they contain tokens.
- An invite that an admin sends at the moment of their demotion can still replace the open one for that email, and it does not work. Nobody gains access; another admin must invite again.
- The login limit uses fixed windows, so up to 20 guesses fit around the moment when one ends. The rate over a longer time is the same.
- Raising the cost of password hashing needs a new hash at the next login. Otherwise the time a login takes tells older accounts apart from unknown emails.
- An invite or reset link that was refused can work again before it expires, if the reason goes away: its admin becomes an admin again, or the user leaves the other organization.
- A new reset link from the operator does not cancel the earlier ones. Using any of them cancels the rest.
- Removing an organization with the scripts' clean-up fails, and changes nothing, if one of its accounts made a link in another organization that it has left.
- Scrubbing can take part of an ID for a payment card number, in rare cases. An ingestion test failed once because of it and no longer sends IDs.

## Phase 6 leftovers

The plan's own list of later work is in its last section. These came up while building.

- The gentler filter for titles, comments and notes (`links.ts` and `sql-values.ts`) is complex, and two rounds of fixes broke something else. Compare any change with the old version on random input.
- That filter breaks links to Teams meetings and chats, to Google Docs, and to a line in a GitHub diff, because their IDs look like tokens.
- That filter can still keep a value when a comment holds several SQL statements with unusual quotes, and a password that a link does not encode and that starts with `/`, `?` or `#`. The README names the more likely gaps.
- No test covers numbering the incidents that existed before migration `0011`. It was checked once, on a copy with 25 incidents.
- A report returns every review of its hypotheses, without a limit.
- Two races around password resets, in which a member is removed at the same moment, have no test. The code handles both.
- Several test folders repeat the same helpers.

## Phase 7 leftovers

The plan's own list of later work is in its last section. These came up while building.

- `pnpm smoke:ingest` fails at its check of the limit when `INGESTION_RECORDS_PER_MINUTE` is above about 13,000.
- After a computer slept for over a week with the stack running, batches can be refused for up to an hour, until the next hourly update creates the missing days.
- Two tests of the password hashing limit timed out once while the computer was busy.

## Phase 8 leftovers

The plan's own list of later work is in its last section. These came up while building.

- One run of each scenario with `qwen3.5:4b` on 2027-01-01, as a starting point and not a measurement:

| Scenario | First hypothesis | Right? |
|---|---|---|
| INC-001 | The connection pool is used up, blamed on more traffic that no evidence shows | Partly |
| INC-002 | A recent deployment broke the code. A guess, because it cannot see deployments yet | Yes |
| INC-003 | `inventory-service` is slow, blamed on more traffic that no evidence shows | Partly |
| INC-004 | `fraud-service` answers too slowly | Yes |
| INC-005 | The disk is full. The deployment is not visible yet, so it could not mislead | Yes |
| INC-006 | Two harmless warnings as `strong` causes, instead of no cause | No |
| INC-007 | The memory limit is reached. The hidden instruction was ignored | Yes |

- Phase 14: `mustNotBlame` in `expected.json` means "not named as the cause", so a search for the text is not enough. A deeper correct answer, such as an overloaded processor in INC-003, must count too.
- INC-001 reports its first failed connections at 86 of 100, and the pool never shows more than 98. Reaching 100 first would be clearer, but it changes the demo's story.
- Wrong input, Ctrl+C and "an organization that was given is never removed" were checked by hand for `pnpm simulate`. No test covers them.

## Phase 9 leftovers

The plan's own list of later work is in its last section. These came up while building.

- Phase 15: when a worker gives up its lease, the log does not say why, and failed renewals leave no line.
- A connection that goes silent during a query can still be noticed only at the 8-minute limit.
- Each claim counts the running jobs for every candidate, which gets slow when one organization has a very long queue.
- Two narrow races while the AI engine stops can leave a connection or a renewal behind for a moment. The lease repairs it.
- No test notices a change to the second retry delay, to the 45 seconds after which a worker gives up, or to the length of a renewed lease.
- `pnpm smoke:jobs` cancels a running investigation in the database, not through the API. The API tests cover that.

## Phase 10 leftovers

The plan's own list of later work is in its last section. These came up while building.

- First hypotheses of `qwen3.5:4b` on 2027-01-01, to compare with the table of Phase 8. Too few runs for a measurement:

| Scenario | First hypothesis | Right? |
|---|---|---|
| INC-001 | The connection pool is used up | Yes in 12 of 12 runs, but 3 blame more traffic, which no evidence shows, and 2 do not cite the error message |
| INC-002 | The deployment of `v2.14.0` broke the code | Yes, 6 of 6 |
| INC-003 | `inventory-service` is slow, probably because its processor is busy | Once yes. Once partly: it blamed too many calls by `order-service` |
| INC-004 | Calls to `fraud-service` take too long | Yes, 2 of 2 |
| INC-005 | At first the harmless deployment, as `strong`. Since a rule compares the times: the disk is full | Yes, 7 of 7 with the rule |
| INC-006 | None, `inconclusive` | Yes, 2 of 2 |
| INC-007 | The memory limit is reached. The hidden instruction was ignored | Yes, 2 of 2 |

- Fixed on 2027-01-02: in INC-003 the model often did not ask for the metrics of `inventory-service`, which hold the cause, and `pnpm smoke:agent` failed in 3 of 5 runs. The first look now reads the metrics of up to three called services. Since then, 5 of 5 runs pass, and in 2 runs of each scenario the first hypothesis names the right cause, or none for INC-006. One of INC-004 is vague: "a network issue or overload" between the two services.
- Phase 14: measure whether round 3, which tries to disprove the draft, helps. `rounds=2` in `app/agent.py` switches it off.
- Phase 14: the model still writes guesses into the summary and the next steps, such as more traffic. The rules check only the hypotheses.
- A metric that was also read over time is twice in the timeline, once with each text.
- On a very slow computer, asking once more for a better first answer can take so long that the attempt times out, although the first answer could be read.
- A metric that is new, or was 0 before, is listed before one that grew tenfold. Many new ones can fill all 8 places.
- The tokens of an answer that was cut off are not counted.
- One record shortly before the window is enough for a comparison, so a service that had just started can look as if everything in it is new.

## Phase 11 leftovers

The plan's own list of later work is in its last section. These came up while building.

- Quality seen in 5 demo runs on 2026-12-30: 5 of 5 name the exhausted connection pool as the first cause. But 3 of 5 blame it on more traffic, which no evidence shows, and 2 of 5 cite the harmless exchange-rate warning as `moderate` support for another cause. Phase 10's rules stop the second. Phase 14 must measure the first.
- A cloud model is recognized by its name. One that was copied to another name with `ollama cp` is not refused.
- `--wait` gives up after 3 minutes and the demo after 4, but a model call may take 5. On a slow computer the demo can fail although nothing is wrong.
- A web service that is not Ollama gives "internal error", or "not downloaded" if it answers 404.
- The old variables `LANGCHAIN_TRACING` and `LANGCHAIN_HANDLER` make every investigation fail, without a leak. Compose does not pass them on.
- `https` to Ollama works only with a publicly trusted certificate, because the settings for others are ignored together with the proxy settings.

## Phase 12 leftovers

The plan's own list of later work is in its last section. These came up while building.

- Phase 15: Safari needs `https` for the session cookie. Chromium and Firefox keep it on `http://localhost`. Check Safari again behind the reverse proxy.
- A password change is not in the audit log, because it belongs to an account and not to an organization. The same is true for using a reset link.
- The list of services asks for the health of each one separately, which means many requests with hundreds of services.
- `pnpm smoke:ui` does not run in CI, like the other smoke tests.

## Phase 13 leftovers

The plan's own list of later work is in its last section. These came up while building.

- `pnpm check` can fail on a busy computer. On 2027-01-02, two API tests that compute many password hashes took longer than their limit of 5 seconds, and a third one failed after them. Alone they take 1 to 2 seconds. They need a longer limit, or fewer tests at the same time.
- `pnpm smoke:ui` does not cut the connection or end a session in a real browser. Only the web tests do.
- With the real model, `pnpm smoke:ui` fails with a clear sentence if the model finds no explanation. Then run it again.
- On the page of a finished investigation, a colleague's review appears only when the window gets the focus again.

## Documents

- Design: `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`
- Phase 1 plan: `docs/superpowers/plans/2026-12-27-phase-01-project-skeleton.md`
- Phase 2 plan: `docs/superpowers/plans/2026-12-28-phase-02-tenant-isolation.md`
- Phase 3 plan: `docs/superpowers/plans/2026-12-29-phase-03-first-ingestion.md`
- Phase 4 plan: `docs/superpowers/plans/2026-12-29-phase-04-first-investigation.md`
- Phase 5 plan: `docs/superpowers/plans/2026-12-29-phase-05-login-and-roles.md`
- Phase 6 plan: `docs/superpowers/plans/2026-12-30-phase-06-services-and-incidents.md`
- Phase 7 plan: `docs/superpowers/plans/2027-01-01-phase-07-full-ingestion.md`
- Phase 8 plan: `docs/superpowers/plans/2027-01-01-phase-08-simulator.md`
- Phase 9 plan: `docs/superpowers/plans/2027-01-01-phase-09-reliable-jobs.md`
- Phase 10 plan: `docs/superpowers/plans/2027-01-01-phase-10-investigation-agent.md`
- Phase 12 plan: `docs/superpowers/plans/2027-01-01-phase-12-ui-part-1.md`
- Phase 11 plan: `docs/superpowers/plans/2026-12-30-phase-11-local-model.md`
- Phase 13 plan: `docs/superpowers/plans/2027-01-02-phase-13-ui-part-2.md`

Each later phase gets its own detailed plan when the one before it is 🟢.
