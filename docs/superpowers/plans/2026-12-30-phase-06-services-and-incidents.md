# Phase 6: Services and Incidents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People manage services, credentials and incidents through the API, from creating an incident to reviewing its report and closing it, and every change leaves an audit entry.

**Architecture:** One append-only `audit_events` table. Each change writes its entry in the same transaction, so neither exists without the other. An incident's timeline is read from those entries, so nothing is recorded twice. New routes follow the existing pattern: `@Access(role)`, `readBody`, and `TenantDatabase.run`. The operator command and the API share the same functions.

**Tech Stack:** Existing stack. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 5, 6, 8, 11 and 13)

## Global Constraints

- Every tenant table has `organization_id`, RLS enabled **and forced**, composite foreign keys, minimal grants and a fixture. Migrations `0001` to `0008` are never edited.
- `SECURITY DEFINER` functions have a fixed `search_path`, are revoked from `public`, and are listed with a reason in `ALLOWED_EXCEPTIONS`.
- Viewer: read services, incidents and reports. Engineer: also create and update incidents, comment, start investigations and review hypotheses. Admin: also manage services and credentials, and read the audit log.
- Resources in another organization return `404`. IDs are checked with `readId` before any query. Errors use `{ "error": { "code", "message", "details" } }` and never repeat input.
- A credential's key is shown once. The API role cannot read `secret_hash`.
- Titles, comments and review notes go through `scrubWritten` before storage. No log line contains any of them.
- An audit entry never holds a title, comment, note, key or token. Only member, invite and password-reset entries hold an email.
- `Idempotency-Key` is required to start an investigation and is unique per organization.
- Every new route is added to `ROUTES` in `apps/api/test/auth/access.test.ts`.
- Automated tests use the server on port 5435, never the development database.

## Review Focus

1. **A double click or a retry starts an investigation twice, even at the same moment:** one investigation exists, and both answers name it (Task 5).
2. **One engineer closes an incident while another starts an investigation or changes it:** one of them wins, the other gets `409`, and the timeline shows the true order (Tasks 4 and 5).
3. **Somebody pastes a password into a title, comment or review note:** it is scrubbed before storage and is in no log (Tasks 4 and 5).
4. **A person who commented, reviewed or changed something leaves the organization:** their name still shows on it (Tasks 1 and 4).
5. **A credential is revoked twice, or while a sender uses it:** the next request with it gets `401`, and the first revocation time stays (Task 3).

## Decisions made in this plan

- **The timeline comes from the audit entries.** The design lists a separate `incident_events` table. It would hold the same facts, so it is not built. The worker adds one entry when an investigation ends, so the timeline shows that too.
- **Service dependencies move to Phase 10.** Only the agent's `get_service_dependencies` tool reads them, so today they would be stored and never used.
- **New route `POST /services/:id/environments`.** The design has no way to add an environment later.
- **Names of environments cannot change, and nothing is deleted.** Senders name their environment in requests, and old incidents point to both.
- **An incident's window, service and environment cannot change.** Its evidence was collected for them. Create a new incident instead.
- **Incident numbers count up from 1 in each organization.** The API returns the number, and screens show it as `INC-014`.
- **Status changes:** `open` to `investigating` or `resolved`; `investigating` to `resolved`; `resolved` to `closed` or `open`; `closed` to `open`. Starting an investigation sets `investigating`, also on a resolved incident, as today. The status that an incident already has counts as unchanged, like an equal title or severity: `200` and no entry. On a closed incident, `{ status: 'closed' }` with a changed title or severity is `409 incident_closed`.
- **A closed incident accepts comments and reviews, but no other change** until it is reopened. Reviews after an incident are normal.
- **Comments and reviews are never edited or deleted.** A new review of the same hypothesis is added, and the newest one counts.
- **Text by people gets a gentler filter than telemetry,** `scrubWritten`, because comments cannot be edited. Links keep their path, query and fragment, except credentials, the secret part of a webhook link, parts that look like a token, and parameters whose name says that they are secret. A query stays too, with its quoted values blanked. Everything else is removed as in telemetry.
- **An investigation is accepted even if Ollama is away.** The API does not talk to the model. The investigation then fails within seconds and says why.
- **Password resets by the operator leave no entry.** They belong to an account, not to one organization. The operator's other changes do.
- **Entries have no foreign key to accounts,** because they must outlive them. The same goes for the authors of comments and reviews. A deleted account shows as `name: null`.
- **A changed role applies to the next request.** Only changes to services, credentials and members also check it again under the organization's lock, as in Phase 5.

## API

All under `/v1`. Lists marked "paged" take `?limit=` (1 to 100, default 50) and `?cursor=`, return the newest first, and end with `nextCursor: string | null`.

| Route | Who | Success | Own errors |
|---|---|---|---|
| `GET /audit-events` | admin | `200` paged `{ events: [{ id, action, createdAt, actor, targetId, incidentId, details }] }`, `actor` is `{ type, id, name, email }` | |
| `GET /services` | viewer | `200` `{ services: [Service] }`, by name; `Service` is `{ id, name, createdAt, environments: [{ id, name }] }` | |
| `POST /services` `{ name, environments: [name] }` | admin | `201` `Service` | `409 name_taken` |
| `GET /services/:id` | viewer | `200` `Service` | |
| `PATCH /services/:id` `{ name }` | admin | `200` `Service` | `409 name_taken` |
| `POST /services/:id/environments` `{ name }` | admin | `201` `{ id, name }` | `409 name_taken` |
| `POST /services/:id/credentials` `{ environmentId, capabilities, expiresInDays? }` | admin | `201` `Credential` and `key` | |
| `GET /services/:id/credentials` | admin | `200` `{ credentials: [Credential] }`, newest first; `Credential` is `{ id, keyId, environment: { id, name }, capabilities, status, createdAt, expiresAt, revokedAt }` | |
| `POST /credentials/:id/revoke` | admin | `200` `Credential` | |
| `POST /incidents` `{ environmentId, title, severity, from, to }` | engineer | `201` `Incident` | |
| `GET /incidents` `?status=&serviceId=` | viewer | `200` paged `{ incidents: [Incident] }`; `Incident` is `{ id, number, title, severity, status, service: { id, name }, environment: { id, name }, from, to, createdAt }` | |
| `GET /incidents/:id` | viewer | `200` `Incident` and `investigations: [Investigation]`, the newest 20 | |
| `PATCH /incidents/:id` `{ title?, severity?, status? }` | engineer | `200` `Incident` | `409 invalid_transition`, `409 incident_closed` |
| `GET /incidents/:id/timeline` | viewer | `200` paged `{ entries: [{ id, action, createdAt, actor: { type, name }, targetId, details, comment? }] }` | |
| `POST /incidents/:id/comments` `{ body }` | engineer | `201` `{ id, body, createdAt }` | |
| `POST /incidents/:id/investigations` `{}` and `Idempotency-Key` | engineer | `201` `Investigation`, or `200` for a repeated key | `400 idempotency_key_required`, `409 idempotency_key_reused`, `409 incident_closed` |
| `GET /investigations/:id` | viewer | `200` `Investigation`: `{ id, incidentId, status, errorCode, createdAt, startedAt, finishedAt }` | |
| `GET /investigations/:id/report` | viewer | `200` `Report`, see Task 5 | `409 no_report` |
| `GET /investigations/:id/evidence/:evidenceId` | viewer | `200` `{ id, label, source, summary, excerpt, query, recordCount, sourceIds }` | |
| `POST /hypotheses/:id/reviews` `{ decision, note? }`, where `note: null` is no note | engineer | `201` `Review`: `{ id, decision, note, reviewer: { name }, createdAt }` | |

Wrong fields give `400 invalid_request` with the field name. Cancelling, investigation steps and follow-ups come with the phases that make them work (see the end).

## Files

| Path | Responsibility |
|---|---|
| `apps/api/migrations/0009_audit_events.sql` | The table, `app.find_actors`, and entries for accepted invites and used resets |
| `apps/api/migrations/0010_credential_management.sql` | Column grants for the API role |
| `apps/api/migrations/0011_incident_management.sql` | Incident numbers, comments and grants |
| `apps/api/migrations/0012_investigation_access.sql` | Idempotency keys, reviews and grants |
| `apps/api/migrations/0013_audit_clock.sql` | The time of an entry is when it is written, not when its transaction began |
| `apps/api/src/audit/` | `audit.ts` (`recordAudit`, `Actor`), `actors.ts` (names), and the controller |
| `apps/api/src/http/page.ts` | `limit` and `cursor` |
| `apps/api/src/services/` | Services and environments |
| `apps/api/src/credentials/` | Gains the credential routes, `capabilities.ts`, and `createCredential` from `operator.ts` |
| `apps/api/src/incidents/` | Gains the incident, comment, timeline, investigation and review routes |
| `apps/ai-engine/app/investigation.py` | One entry when an investigation ends |
| `scripts/smoke-incidents.mjs` | The proof on the running stack (`pnpm smoke:incidents`) |

---

### Task 1: Audit log

**Files:**
- Create: `apps/api/migrations/0009_audit_events.sql`, `apps/api/src/audit/audit.ts`, `actors.ts`, `audit.controller.ts`, `audit.module.ts`, `apps/api/src/http/page.ts`
- Modify: `apps/api/src/database/schema.ts`, `apps/api/src/app.module.ts`, `apps/api/src/members/*.ts`, `apps/api/src/incidents/incidents.ts`, `apps/api/src/operator/*.ts`, `apps/ai-engine/app/investigation.py`, `apps/ai-engine/tests/conftest.py`, `scripts/stack.mjs` and the scripts that count rows
- Test: `apps/api/test/audit/audit.test.ts`, `apps/api/test/http/page.test.ts`, `apps/api/test/isolation/{fixtures,checks,cross-tenant.test,protection-rules}.ts`, `apps/ai-engine/tests/test_investigation.py`

**Interfaces:**
- Produces, in `audit.ts`:

```ts
export type Actor = { type: 'user'; id: string } | { type: 'operator' }
export const OPERATOR: Actor
export type AuditAction =
  | 'organization.created' | 'organization.renamed'
  | 'member.role_changed' | 'member.removed'
  | 'invite.created' | 'invite.accepted'
  | 'password_reset.created' | 'password_reset.used'
  | 'service.created' | 'service.renamed' | 'environment.created'
  | 'credential.created' | 'credential.revoked'
  | 'incident.created' | 'incident.updated' | 'incident.status_changed' | 'incident.commented'
  | 'investigation.started' | 'investigation.finished' | 'hypothesis.reviewed'
export function recordAudit(trx: Transaction<Database>, entry: {
  organizationId: string; actor: Actor; action: AuditAction; targetId: string
  incidentId?: string; details?: Record<string, unknown>
}): Promise<void>
```

- Produces, in `actors.ts`: `findActors(trx, ids: string[]): Promise<Map<string, { name: string; email: string }>>`
- Produces, in `page.ts`: `readPage(query: Record<string, unknown>): { limit: number; cursor: string | null }` and `toPage<T extends { id: string }>(rows: T[], limit: number): { items: T[]; nextCursor: string | null }`. Callers fetch `limit + 1` rows with `id < cursor`, ordered by `id` descending. IDs are UUIDv7, so that is newest first.
- `createIncident` and `startInvestigation` take `actor: Actor` in their input. `createInvite` derives the actor from `createdBy`.

- [ ] **Step 1: Compare columns in the isolation tests**

Today they compare only whether a role may update a table at all. Add to `Fixture`:

```ts
/** The columns each app role may update. Checked against the database. */
updatable: { opspilot_api: string[]; opspilot_worker: string[] }
/** Columns that a role with `select` must still not read. */
hidden?: { opspilot_api?: string[]; opspilot_worker?: string[] }
/** The row an app role inserts, if it may set fewer columns than `row` does. */
appRow?(organizationId: string, ids: Record<string, string>): Record<string, unknown>
```

A new check `hasListedColumns` compares both lists with `has_column_privilege`. `invites` hides `token_hash` from the API. `cannotInsertForAnother`, `cannotAttach` and `canWriteOwnRow` use `appRow` where there is one.
Run: `pnpm db:test && pnpm --filter @opspilot/api exec vitest run test/isolation`. Expected: PASS for the grants as they are. Remove one listed column. Expected: FAIL. Put it back.

- [ ] **Step 2: Write the failing tests**

`page.test.ts`: the default is 50; `1` and `100` pass; `0`, `101`, `1.5`, `''`, `'x'` and a repeated parameter (an array) give `400` naming `limit`; a cursor that is not a UUID gives `400` naming `cursor`; three rows with limit 2 give two items and the second one's ID.

`audit.test.ts`:

| Test | Asserts |
|---|---|
| `every change by a member leaves one entry` | A table with every route of `ROUTES` that is not `GET`, `public` or `credential`, plus accepting an invite and using a reset. Each entry gives a valid request and the expected `action`, actor and `details`. Exactly one new row each |
| `every route that changes something is in that table` | Compares it with `ROUTES`. Only signing out and switching the organization are excused, by name |
| `a refused change leaves no entry` | Removing the last admin, a viewer's rename, an unknown member |
| `a change to the same value leaves no entry` | The same role, the same organization name |
| `lists the newest first, page by page` | 5 entries with limit 2: pages of 2, 2 and 1, no gaps or repeats, although a new entry arrives in between |
| `names an actor who has left, and only actors of this organization` | A removed member still has a name; `app.find_actors` returns nothing for a member of another organization |
| `another organization's entries are never listed` | |

`details`: `{ role, email }` for `invite.created` and `invite.accepted`; `{ from, to, email }` for `member.role_changed`; `{ role, email }` for `member.removed`; `{ email }` for both resets; `{}` for `organization.*`. The target of member and reset entries is the membership's ID.

`test_investigation.py`: a saved result adds one `investigation.finished` entry with `{"status": "completed"}` and the incident's ID; `fail_investigation` adds one with `{"status": "failed", "errorCode": "timeout"}`; calling it again adds none.

- [ ] **Step 3: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/audit test/http/page.test.ts` and `uv run --directory apps/ai-engine pytest tests/test_investigation.py`
Expected: FAIL, no module `audit.js` and no relation `audit_events`.

- [ ] **Step 4: Write the migration**

```sql
create table audit_events (
  id uuid primary key default uuidv7(),
  organization_id uuid not null references organizations (id),
  actor_type text not null check (actor_type in ('user', 'operator', 'system')),
  -- No foreign key: an entry must outlive the account.
  actor_id uuid,
  action text not null check (action ~ '^[a-z_]+\.[a-z_]+$'),
  target_id uuid not null,
  incident_id uuid,
  details jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now(),
  check ((actor_type = 'user') = (actor_id is not null)),
  foreign key (organization_id, incident_id) references incidents (organization_id, id)
);
create index on audit_events (organization_id, id);
create index on audit_events (organization_id, incident_id, id);
create index on audit_events (organization_id, actor_id);
```

RLS as in `migrations/README.md`. The API gets `select` and `insert`, the worker only `insert`, both without `id` and `created_at`. Nobody gets `update` or `delete`.

`app.find_actors(user_ids uuid[]) returns table (id uuid, name text, email text)`, security definer: only accounts with an entry in the current organization. Replace `identity.join_by_invite` and `app.use_password_reset` with their current bodies plus the insert. The second adds nothing for an operator's link, whose `organization_id` is null.

- [ ] **Step 5: Record the changes that exist today**

All in the transaction of the change, and only if something changed. `issue` in `password-resets.service.ts` reads the email from `app.list_members()`. `createOrganization`, `createCredential`, `createIncident` and `startInvestigation` record too. The worker inserts with `actor_type = 'system'` where it ends an investigation, only when its update changed a row.

- [ ] **Step 6: Add `GET /audit-events`, then update what lists tables**

`TABLES` in `stack.mjs` and the table lists in `conftest.py` start with `audit_events`. `onlyRows` counts one entry by default, for the creation of the organization. `smoke-ingest.mjs` and `smoke-login.mjs` list their exact numbers.

- [ ] **Step 7: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps scripts && git commit -m "feat: record every change in an audit log"
```

### Task 2: Services and environments

**Files:**
- Create: `apps/api/src/services/services.service.ts`, `services.controller.ts`, `services.module.ts`
- Modify: `apps/api/src/app.module.ts`, `apps/api/src/http/input.ts`, `apps/api/src/members/members.service.ts` (export `lockForAdmin`), `apps/api/src/operator/main.ts`
- Test: `apps/api/test/services/services.test.ts`, `apps/api/test/http/input.test.ts`, `apps/api/test/auth/access.test.ts`, `apps/api/test/audit/audit.test.ts`

**Interfaces:**
- Consumes: `recordAudit`, `Actor`.
- Produces: `readSlug(value: unknown, field: string): string` in `input.ts`, with the rule `/^[a-z0-9][a-z0-9-]{0,62}$/` that `operator/main.ts` has today and then imports. `ServicesService` with `list`, `find`, `create`, `rename` and `addEnvironment`.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `an admin creates a service with its environments` | `201`; `GET` by ID and the list return the same `Service`; environments are sorted by name |
| `refuses invalid names without repeating them` | `''`, `'Payment'`, `'a b'`, `'x'.repeat(64)`, `7`; no environments, 21 of them, or one twice: `400` naming `name` or `environments` |
| `a name is taken only in its own organization` | The second creation, and a rename to it, give `409 name_taken` and change nothing; another organization may use it |
| `two admins create the same service at the same moment` | One `201`, one `409`, one service, one entry |
| `a new environment is added once` | `201`, then `409 name_taken` |
| `another organization's service does not exist` | `GET`, `PATCH` and `POST environments` give `404`, and so does a malformed ID |

Audit: `service.created` `{ name, environments }`, `service.renamed` `{ from, to }`, `environment.created` `{ serviceId, name }`. Add the five routes to `ROUTES`.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/services test/auth/access.test.ts`
Expected: FAIL, `404` for the new routes.

- [ ] **Step 3: Implement**

Changes run after `lockForAdmin`. The operator's `create-credential` does not take that lock, so a unique violation (`23505`) can still happen: it also becomes `name_taken`. A rename sets `updated_at`. No migration is needed, because the grants exist since `0002`.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(api): manage services and environments"
```

### Task 3: Credentials

**Files:**
- Create: `apps/api/migrations/0010_credential_management.sql`, `apps/api/src/credentials/capabilities.ts`, `credentials.service.ts`, `credentials.controller.ts`, `credentials.module.ts`
- Modify: `apps/api/src/operator/operator.ts` and `main.ts`, `apps/api/src/credentials/credential.guard.ts`, `apps/api/src/app.module.ts`, `docs/sending-telemetry.md`
- Test: `apps/api/test/credentials/credentials.test.ts`, `apps/api/test/isolation/fixtures.ts`, and the two lists of routes

**Interfaces:**
- Produces: `CAPABILITIES` and `Capability` in `capabilities.ts`. In `credentials.service.ts`, `insertCredential(trx, { organizationId, actor, serviceId, environmentId, capabilities, expiresAt? }): Promise<{ id: string; key: string }>`, which the operator's `createCredential` calls after it has found or created the service.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `a new key sends telemetry` | `201`; the key matches `/^opk_[0-9a-f]{16}_[\w-]{43}$/`; ingestion with it gives `202` |
| `the key is shown only once` | The list has `keyId` but neither the key, its secret nor its hash; no log line has them (`captureOutput`) |
| `a revoked key stops working at once` | Ingestion gives `401 invalid_credential`; a second revoke gives `200`, the same `revokedAt`, and no second entry |
| `rotation keeps the other key working` | Two keys for one environment, one revoked |
| `lists the status of each` | `active`, `expired` and `revoked`, by the database's clock; a revoked one that has also expired is `revoked` |
| `refuses invalid input` | No or unknown or repeated capabilities; `expiresInDays` of `0`, `1.5`, `100000` and `'7'`: `400` with the field name |
| `the environment must belong to the service` | The environment of another service, and of another organization: `404` |
| `another organization's credential does not exist` | List and revoke give `404`, and it keeps working |

Audit, with the credential as the target: `credential.created` `{ serviceId, environmentId, capabilities, expiresAt }`, `credential.revoked` `{ serviceId, environmentId }`. Without `expiresInDays`, `expiresAt` is null and the key never expires.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/credentials test/isolation`
Expected: FAIL, `404` for the routes and no grants for the fixture.

- [ ] **Step 3: Write the migration and the code**

```sql
grant select (id, organization_id, service_id, environment_id, key_id, capabilities, created_at, expires_at,
    revoked_at),
  insert (organization_id, service_id, environment_id, key_id, secret_hash, capabilities, expires_at),
  update (revoked_at)
  on integration_credentials to opspilot_api;
```

The fixture lists `secret_hash` as `hidden`. Never use `returningAll` or `selectAll` on this table. Revoking updates only `where revoked_at is null`. `docs/sending-telemetry.md` replaces "There is no command to revoke one yet" with the request that does it, and explains rotation.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps docs && git commit -m "feat(api): create, list and revoke credentials"
```

### Task 4: Incidents, comments and the timeline

**Files:**
- Create: `apps/api/migrations/0011_incident_management.sql`, `apps/api/src/incidents/incidents.controller.ts`, `incidents.service.ts`, `comments.ts`, `timeline.ts`, `incidents.module.ts`
- Modify: `apps/api/src/incidents/incidents.ts`, `apps/api/src/operator/main.ts`, `apps/api/src/http/input.ts`, `apps/ai-engine/tests/conftest.py`
- Test: `apps/api/test/incidents/incidents.test.ts`, `incident-routes.test.ts`, `timeline.test.ts`, `apps/api/test/http/input.test.ts`, `apps/api/test/isolation/fixtures.ts`, and the two lists of routes

**Interfaces:**
- Produces, in `incidents.ts`: `findPlace(trx, { service, environment }): Promise<string>` returns the environment's ID, for the operator; `createIncident(tenants, { organizationId, actor, environmentId, title, severity, from, to }): Promise<string>`; `STATUSES` and `TRANSITIONS: Record<Status, Status[]>`.
- Produces, in `input.ts`: `readText(value: unknown, field: string, maxLength: number): string`. Like `readName`, but it allows tabs and line breaks, and turns `\r\n` into `\n`.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `numbers incidents from 1 in each organization` | 1, 2 and 3 in one, 1 in another; ten created at the same moment get ten different numbers without gaps |
| `refuses invalid input` | The title rules; an unknown severity; a time without a zone; a window that is empty, longer than 6 hours or ends in the future: `400` naming `title`, `severity`, `from` or `to` |
| `scrubs a secret from a title and a comment` | Each secret of `planted-secrets.ts` that `scrubWritten` removes, in each: not in the answer, the database, or the log |
| `follows the allowed status changes only` | All 16 pairs, against the list under "Decisions": `200`, `200` and no change for the same status, or `409 invalid_transition` and no change |
| `a closed incident takes a comment but no other change` | `409 incident_closed` for title and severity; `201` for a comment; `{ status: 'open', severity }` together is `200` |
| `two status changes at the same moment` | Both move `resolved`, one to `closed` and one to `open`. The second is checked against the first one's result, and the entries' `from` and `to` form a chain |
| `lists by page, status and service` | Newest first; an unknown status gives `400`; a service of another organization gives an empty list |
| `the timeline shows who did what` | Created, commented (with the text), severity changed, resolved, closed, in reverse order with names; a viewer may read it; it contains no email |
| `a commenter who left keeps the name` | |
| `another organization's incident does not exist` | Every route gives `404`, and so does creating an incident for an unknown environment or one of another organization |

The operator's messages in `operator.test.ts` stay exactly as they are.

Audit, with `incidentId` set: `incident.created` `{ number, severity }`; `incident.updated` `{ fields: ['title', 'severity'], severity?: { from, to } }`, never the title; `incident.status_changed` `{ from, to }`; `incident.commented` `{}` with the comment as the target. A `PATCH` that changes a field and the status writes one entry for each of the two.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/incidents`
Expected: FAIL, `404` for the routes and no column `number`.

- [ ] **Step 3: Write the migration**

- `incidents.number integer`, filled for existing rows by `created_at, id` in each organization (lift and restore the forced RLS, as the README says), then `not null check (number > 0)` and `unique (organization_id, number)`.
- `incident_comments`: `id`, `organization_id`, `incident_id`, `author_id uuid not null` without a foreign key, `body text not null check (length(body) between 1 and 4000)`, `created_at`; the composite key to `incidents`, RLS, and an index on `(organization_id, incident_id, id)`.
- The API gets on `incidents` `select`, `insert` without `id`, `status` and `created_at`, and `update (title, severity, status)`; on `incident_comments` `select` and `insert (organization_id, incident_id, author_id, body)`.

The `incidents` fixture uses a random `number`, or `cannotAttach` would fail on the unique key instead of the foreign key. `conftest.py` uses the highest number plus one.

- [ ] **Step 4: Implement**

- `createIncident` takes `lockOrganization`, then the highest number plus one. Its errors become `ApiError(400, 'invalid_request', <the same text>, { field })`.
- A change to an incident first locks its row with `forNoKeyUpdate`, then checks the status it reads there. `startInvestigation` changes from `forUpdate` to the same lock.
- Titles go through `readName`, comments through `readText`, then both through `scrubWritten`, and the length is checked again.
- The timeline reads `audit_events` by `incident_id`, and joins the text of comments by `target_id`. Names come from `findActors`.

- [ ] **Step 5: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(api): manage incidents, comments and their timeline"
```

### Task 5: Investigations, reports and reviews

**Files:**
- Create: `apps/api/migrations/0012_investigation_access.sql`, `apps/api/src/incidents/investigations.controller.ts`, `investigations.service.ts`, `reviews.ts`
- Modify: `apps/api/src/incidents/incidents.ts`, `report.ts`, `timeline.ts`, `incidents.module.ts`
- Test: `apps/api/test/incidents/investigation-routes.test.ts`, `reviews.test.ts`, `report.test.ts`, `apps/api/test/isolation/fixtures.ts`, and the two lists of routes

**Interfaces:**
- Produces: `startInvestigation(tenants, { organizationId, actor, incidentId, idempotencyKey: string | null }): Promise<{ id: string; isNew: boolean }>`. The operator passes null.
- `report.ts` exports `readContent`, and `Hypothesis` gains `id`.

```ts
interface Report {
  testOutput: boolean
  model: string | null
  summary: string
  window: { from: string; to: string }
  observations: { evidence: string; text: string }[]
  hypotheses: {
    id: string; statement: string; strength: string
    supports: string[]; contradicts: string[]   // labels of evidence
    reviews: Review[]                           // newest first
  }[]
  evidence: { id: string; label: string; source: string; summary: string; recordCount: number }[]
  nextSteps: string[]
  dataGaps: string[]
}
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `starts an investigation and its job` | `201`; one row in each table; the incident is `investigating`; entries for the start and, if the status changed, for the status |
| `a repeated key returns the first investigation` | `200` with the same ID, one job, one entry; also after the incident was closed |
| `ten equal requests at the same moment start one investigation` | One `201`, nine `200`, all with the same ID |
| `a key used for another incident is refused` | `409 idempotency_key_reused`, also when both arrive at the same moment; another organization may use the same key |
| `the key is required` | Missing, empty, with a space, or 201 characters: `400 idempotency_key_required` |
| `closing and starting at the same moment` | From `resolved`: either the incident is closed and the start got `409 incident_closed`, or it is `investigating` and closing got `409 invalid_transition` |
| `shows each status` | All six, with `errorCode` for `failed`; the report of all but `completed` and `inconclusive` gives `409 no_report` |
| `returns the report with its evidence and reviews` | The whole `Report` with `toEqual`, for a real model, the fake one, and content without `model` |
| `a report with unexpected content is an internal error` | `500`, and nothing of the content in the answer or the log |
| `an engineer reviews a hypothesis` | `accepted`, `rejected` and `confirmed`; a second review is added and comes first; a viewer gets `403`; an unknown decision gives `400` |
| `scrubs a secret from a review note` | As in Task 4 |
| `another organization's investigation, evidence and hypothesis do not exist` | `404`; also evidence of another investigation of the same organization |

Audit, with `incidentId` set: `investigation.started` `{}`, `hypothesis.reviewed` `{ decision, investigationId }`. The timeline shows both, and `investigation.finished` from the worker.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @opspilot/api exec vitest run test/incidents`
Expected: FAIL, `404` for the routes.

- [ ] **Step 3: Write the migration**

- `investigations.idempotency_key text check (idempotency_key ~ '^[!-~]{1,200}$')` with `unique (organization_id, idempotency_key)`. Null for the operator, and nulls do not collide.
- `hypothesis_reviews`: `id`, `organization_id`, `investigation_id`, `hypothesis_id`, `reviewer_id uuid not null` without a foreign key, `decision text check (decision in ('accepted', 'rejected', 'confirmed'))`, `note text check (length(note) between 1 and 2000)`, `created_at`; the composite key to `investigation_hypotheses`, RLS, and an index on `(organization_id, investigation_id, id)`.
- The API gets `select` on `investigations` and the four result tables; `insert (organization_id, incident_id, idempotency_key)` on `investigations`; `insert (organization_id, investigation_id)` on `jobs`, and nothing else there; `select` and `insert` without `id` and `created_at` on `hypothesis_reviews`.

The `jobs` fixture needs an `appRow` without `status`.

- [ ] **Step 4: Implement**

Order in `startInvestigation`, in one transaction: lock the incident; if the key exists, return its investigation or refuse it; check that the incident is not closed; insert `on conflict (organization_id, idempotency_key) do nothing`. No row back means that a request for another incident used the key at the same moment, so the answer is `idempotency_key_reused`.

- [ ] **Step 5: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(api): start investigations, read reports and review hypotheses"
```

### Task 6: Proof on the running stack

**Files:**
- Create: `scripts/smoke-incidents.mjs`
- Modify: `scripts/stack.mjs`, `package.json`, `README.md`, `apps/api/migrations/README.md`, `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md`, `docs/TRACKER.md`

**Interfaces:**
- Consumes: every route above. `newPerson`, `call`, `join` and `invite` move from `smoke-login.mjs` to `stack.mjs`, and `tellStory` from `demo.mjs` to a new `scripts/story.mjs`, with unchanged behavior.
- Produces: `pnpm smoke:incidents`.

- [ ] **Step 1: Write the script**

1. Create two organizations. Invite an admin, an engineer and a viewer into the first, and an admin into the second.
2. The admin creates a service with an environment, and a credential. Send the demo's story with its key.
3. The engineer creates an incident, starts an investigation twice with one key, and gets one investigation. Poll it every 2 seconds, for up to 90 seconds.
4. The viewer reads the report. Every label a hypothesis cites is in the evidence, and each evidence item opens.
5. The engineer reviews a hypothesis if there is one, comments with a planted password, then resolves and closes the incident. Starting another investigation gives `409`.
6. The timeline has every step in order. The audit log has exactly one entry for each change of the run. The engineer and the viewer cannot read it.
7. The admin revokes the credential, and sending with it gives `401`.
8. The second organization's admin gets `404` for the service, credential, incident, investigation, evidence and hypothesis.
9. No key, token, password, cookie or planted secret is in any container's log or the database. Remove everything.

It must pass with the real and the fake model, so it checks no wording of the model.

- [ ] **Step 2: Prove it**

Back up the development database. Run: `pnpm stack:up`, then `pnpm smoke:incidents`, `pnpm smoke`, `pnpm smoke:ingest`, `pnpm smoke:login` and `pnpm demo`.
Expected: migrations `0009` to `0012` applied, only `PASS` lines, and the same rows in the development database as before.
Run `pnpm smoke:incidents` once more with `LLM_PROVIDER=fake`, then restore the default. Expected: only `PASS` lines.
Then break one thing at a time on a copy: skip one `recordAudit`, ignore the idempotency key, and skip the check for a closed incident. Expected: the tests or the script fail each time.

- [ ] **Step 3: Document it**

- README: "Investigate an incident" shows the requests, with the operator commands as the alternative. The table of commands gains `pnpm smoke:incidents`.
- `migrations/README.md`: the new fields of a fixture, and how to record a change.
- Design: section 6 drops `incident_events` and says where the timeline comes from; section 11 gains `POST /services/:id/environments`.
- Tracker: dependencies under Phase 10, and the Phase 2, 3, 4 and 5 leftovers that are done now are removed.

- [ ] **Step 4: Run every check, commit, review, then mark the phase**

Run `pnpm check` on its own. Expected: all pass.

```bash
git add scripts apps package.json README.md docs
git commit -m "feat: prove the incident flow on the running stack"
```

After the final review and its fixes, set Phase 6 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- **Phase 7:** the attribute names an admin allows per service, `POST /integrations/test`, and when a credential was last used.
- **Phase 9:** cancelling, at most two running investigations per organization, and recovery of one that stays `running`.
- **Phase 10:** service dependencies, investigation steps, and follow-ups with a note, because the agent must use all three.
- **Phase 12:** screens, generated API types, a list of open invites, and changing your own password. Its forms must create an `Idempotency-Key` for each new start, not for each click.
- **Phase 13:** showing titles, comments and reports as plain text. The API returns them as stored.
- **Phase 15:** purging must also cover comments and review notes. Emails in audit entries must go when an account is deleted.
