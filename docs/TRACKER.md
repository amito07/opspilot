# OpsPilot MVP Tracker

**Now:** Phase 4, plan written and waiting for approval
**Progress:** 3 of 15 phases done

🟢 done | 🟡 in progress | ⬜ not started | 🔴 blocked

A phase turns 🟢 only when its "Done when" check has been run and passed. The date and proof go in the log below. Work on the next phase starts after that.

| # | Phase | Goal | Done when | Status |
|---|---|---|---|---|
| 1 | Project skeleton | API, AI worker and database run together | One command starts all three in Docker and the smoke test passes | 🟢 |
| 2 | Tenant isolation | One organization can never see another's data | Cross-tenant tests pass using the real app database roles | 🟢 |
| 3 | First ingestion | Accept logs and metrics safely | A batch sent with a credential is stored under the right organization, and planted secrets are nowhere in the database or app logs | 🟢 |
| 4 | First investigation | Prove the full path with a fake AI model | One command sends telemetry, creates an incident, runs an investigation and prints a report with evidence links | ⬜ |
| 5 | Login and roles | People sign in with the right permissions | Admin, engineer and viewer tests pass, including invites and safe password resets | ⬜ |
| 6 | Services and incidents | Manage services, credentials and incidents by API | Full create-to-close incident flow passes, with an audit entry for each change | ⬜ |
| 7 | Full ingestion | Handle deployments, limits, duplicates and old data | Tests pass for bad records, repeats, quotas and 14-day cleanup | ⬜ |
| 8 | Simulator | Realistic incidents on demand | All 7 scenarios load through the public API, and no answers leak into the telemetry | ⬜ |
| 9 | Reliable jobs | Investigations survive failures | Tests pass for a killed worker, retries, cancellation and duplicate starts | ⬜ |
| 10 | Investigation agent | Controlled tools, evidence rules and budgets | With the fake model, invented evidence is rejected, and scope and budget limits hold | ⬜ |
| 11 | Gemini | Use the real model on simulated data | One scenario completes with Gemini; a blank key gives a clear message; planted secrets are not sent | ⬜ |
| 12 | UI part 1 | Login, services and incident screens | A browser test signs in, creates a credential and creates an incident | ⬜ |
| 13 | UI part 2 | Live progress and report review | A browser test goes from incident to an accepted hypothesis | ⬜ |
| 14 | AI evaluation | Measure investigation quality | Every scenario is correct in at least 4 of 5 Gemini runs, with cost and speed recorded | ⬜ |
| 15 | Trial ready | Safe to connect a real application | A backup is restored, the load test meets its targets, a data purge works and the integration guide has been followed end to end | ⬜ |

## Needed from you

| Before phase | What | Status |
|---|---|---|
| 1 | Docker Desktop running | 🟢 |
| 11 | Gemini API key (simulated data only) | ⬜ |
| After 15 | Billing enabled on the Gemini project, before any real telemetry | ⬜ |
| After 15 | A real application to connect, and a server to run Docker | ⬜ |

## Log

| Date | Phase | Result and proof |
|---|---|---|
| 2026-12-27 | 1 | 🟢 Smoke test 4 of 4. Both apps survive a database stop and recover without a restart. 28 tests, lint, types and formatting pass. Independent review done and its 3 important findings fixed. CI is written but has not run, because the repo is not on GitHub yet. |
| 2026-12-28 | 2 | 🟢 Cross-tenant tests pass as the real API and worker roles, and 9 of them fail when protection is switched off on purpose. 180 tests, lint, types and formatting pass. The Phase 1 database was upgraded in place with its data kept, and both running apps use restricted roles. Each task and the whole branch were reviewed independently; every critical and important finding is fixed. CI has still not run. |
| 2026-12-29 | 3 | 🟢 On the running stack, a batch sent with a credential landed under the right organization, and none of 19 planted secrets was in the database, the answers or the container logs (16 of 16 checks). The leak checks fail when a secret is let through on purpose. 774 tests, lint and types pass. A flood of large batches from one organization no longer fails or blocks another's requests. Each task and the whole branch were reviewed independently; every critical and important finding is fixed. CI has still not run. |

## Phase 1 leftovers (minor)

- API logs a database timeout only as `Error`; a clearer label would help.
- CI does not build the Docker images or run the smoke test.
- CI would run twice for a pull request from a branch in this repo.

## Phase 2 leftovers (minor)

None of these exposes another organization's data today.

- Phase 4: the worker's connection pool must discard a connection that is closed or not idle. Document that `pipeline()` cannot be opened around `tenant_transaction`.
- Isolation tests: handle a `delete` grant on a table with child rows. Also report `CREATE` on a schema, unenforced foreign keys, `*_id` columns without a foreign key, and every kind of role membership.
- Setup: print a reason when the database host is unreachable, reset role memberships, and stop app roles from being able to hold the setup lock. Test a password change and the failed-migration message.
- When a rollback fails, the API reports that error instead of the original one.
- A `BEGIN` that times out leaves an empty transaction open until the connection is next used.
- One lost-connection test could fail on a very slow machine.

## Phase 3 leftovers (minor)

- Redaction cannot catch everything. The known gaps are listed in `docs/sending-telemetry.md`, and senders must filter at the source.
- Redaction sometimes removes harmless text, for example "delete from cart failed" or "select plan.pdf from the list".
- Phase 6: a command or screen to revoke a credential. Until then only its expiry stops it. Leave `secret_hash` out of the API role's grant.
- Phase 7: the partitioned tables need a new primary key that includes the timestamp, so both telemetry tables must be rebuilt.
- Phase 7: large batches still use a lot of processor time, so quotas matter.
- Before outside customers: the API reads up to 1 MB before it checks the credential, so requests without one need their own limit.
- A slow or unreachable database answers 500. A 503 would tell senders more clearly to try again.
- Add the newest token prefixes to the generated slow-input test. That test measures time and has not run on a CI machine yet.
- `smoke:ingest`: after Ctrl+C, a cleanup failure is reported as "interrupted" instead of its real reason.
- The operator command has no test that runs it as a separate program.

## Documents

- Design: `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`
- Phase 1 plan: `docs/superpowers/plans/2026-12-27-phase-01-project-skeleton.md`
- Phase 2 plan: `docs/superpowers/plans/2026-12-28-phase-02-tenant-isolation.md`
- Phase 3 plan: `docs/superpowers/plans/2026-12-29-phase-03-first-ingestion.md`
- Phase 4 plan: `docs/superpowers/plans/2026-12-29-phase-04-first-investigation.md`

Each later phase gets its own detailed plan when the one before it is 🟢.
