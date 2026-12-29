# Phase 5: Login and Roles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People sign in and can do only what their role allows. Admins invite members and reset passwords without ever gaining access to another organization.

**Architecture:** Accounts, sessions and reset links span organizations, so they live in a separate `identity` schema that no app role can touch. The API reaches them only through narrow `SECURITY DEFINER` functions. Memberships and invites are normal tenant tables. One global guard checks the session, the origin and the role, and refuses every route that does not declare who may use it.

**Tech Stack:** Existing stack. No new dependencies: Node 26 includes Argon2id (`node:crypto`), and Express sets cookies.

**Spec:** `docs/superpowers/specs/2026-12-27-opspilot-mvp-design.md` (sections 5, 6, 11, 13, 15 step 3)

## Global Constraints

- Every tenant table has `organization_id`, RLS enabled **and forced**, composite foreign keys, minimal grants and a fixture. Migrations `0001` to `0005` are never edited.
- `SECURITY DEFINER` functions have a fixed `search_path`, are revoked from `public`, and are listed with a reason in `ALLOWED_EXCEPTIONS`.
- Passwords use Argon2id. Sessions are opaque server-side records in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie: 12-hour idle and 7-day absolute expiry.
- State-changing requests check `Origin`. Login attempts are rate-limited.
- Invite links are single-use and valid for 72 hours. An invite to an email that already has an account requires signing in to that account; it never sets a new password.
- An admin can reset a password only for a user who belongs to that organization alone. The check runs when the link is issued **and** when it is used. A reset ends all sessions.
- Resources in another organization return `404`. Errors use `{ "error": { "code", "message", "details" } }`.
- Tokens are 256 random bits, shown once and stored as a SHA-256 hash. No log line or error contains a password, token, cookie or email.
- Automated tests use the server on port 5435, never the development database.

## Review Focus

1. **A role change or removal while the person is signed in:** it applies to their next request, not at their next login (Tasks 1 and 3).
2. **Two admins remove or demote each other at the same moment:** one admin always remains (Task 3).
3. **A user joins a second organization while a reset link is open, or at the same moment it is used:** the link stops working (Task 4).
4. **An admin who was removed still holds an invite or reset link they created:** it no longer works (Tasks 3 and 4).
5. **The same email in different capitals or with spaces, and many parallel guesses:** one account, and the limit holds (Tasks 1 and 2).

## Decisions made in this plan

- **Links are tokens for now.** The pages that open them arrive in Phase 12, so the API and the operator command return the token itself.
- **The first admin is invited, not created.** `invite-admin` prints a token, so no password passes through the command line. It also rescues an organization that has lost its admins.
- **Login limit:** 10 attempts per email in 15 minutes, then `429` with `Retry-After`. A successful login resets it. Unknown emails are counted the same way. Someone who knows an email can therefore block new logins for it for up to 15 minutes; open sessions keep working. A limit per network address belongs in the reverse proxy (Phase 15), because behind Docker or a proxy every request has the same address.
- **Passwords:** 12 to 128 characters, with no rules about symbols. Argon2id with 19 MiB, 2 passes and 1 lane, stored as a standard string so the cost can be raised later.
- **Reset links last 24 hours.** The design gives no number.
- **A new invite for the same email replaces the open one.** That is also how a mistaken invite is cancelled until there is a screen for it.
- **Links die with their creator's rights.** Accepting an invite or using a reset checks that the admin who issued it is still an admin there.
- **Emails are not proven.** OpsPilot sends no email, so the first person to use an invite owns the account. Email delivery is already required before outside customers.
- **An admin can find out whether an email has an account.** Creating an invite does not tell, but the admin holds the link, and opening it asks an existing account to sign in. Only sending the link to the invited address closes this, so it waits for email delivery.
- **Audit entries arrive in Phase 6**, which must also cover the member, invite, reset and organization changes built here.

## API

All under `/v1`. "Origin" means the `Origin` header must equal `WEB_ORIGIN`.

| Route | Who | Success | Own errors |
|---|---|---|---|
| `POST /auth/login` `{ email, password }` | public, Origin | `200` and cookie | `401 invalid_login`, `429 too_many_attempts` |
| `POST /auth/logout` | signed in | `204`, cookie cleared | |
| `GET /auth/me` | signed in | `200` `{ user: { id, email, name }, activeOrganization: { id, name, role } \| null, organizations: [{ id, name, role }] }` | |
| `POST /auth/active-organization` `{ organizationId }` | signed in | `204` | `404 not_found` |
| `GET /organization` | viewer | `200` `{ id, name }` | |
| `PATCH /organization` `{ name }` | admin | `200` | |
| `GET /members` | admin | `200` `{ members: [{ id, email, name, role, createdAt }] }` | |
| `PATCH /members/:id` `{ role }` | admin | `200` | `409 last_admin` |
| `DELETE /members/:id` | admin | `204` | `409 last_admin` |
| `POST /invites` `{ email, role }` | admin | `201` `{ id, token, expiresAt }` | `409 already_member` |
| `POST /invites/:token/accept` `{ name, password }`, or `{}` when signed in | public, Origin | `200` and cookie | `404 invalid_link`, `409 sign_in_required`, `403 wrong_account`, `409 already_member` |
| `POST /members/:id/password-reset` | admin | `201` `{ token, expiresAt }` | `409 operator_reset_required` |
| `POST /password-resets/:token` `{ password }` | public, Origin | `204` | `404 invalid_link` |

Shared errors: `401 not_signed_in`, `403 forbidden` (role too low), `403 no_active_organization`, `403 origin_not_allowed`, `400 invalid_request` with the field name and never its value, and `503 busy` with `Retry-After` on the three routes that hash a password (login, accepting an invite and using a reset link), when too many are waiting already. A malformed ID is `404`, checked before any query. An expired, used, replaced or unknown link always gives the same `invalid_link`. `/members` is not paged: an organization has few members.

## Files

| Path | Responsibility |
|---|---|
| `apps/api/migrations/0006_accounts.sql` | `identity` schema, users, sessions, login attempts, memberships and their functions |
| `apps/api/migrations/0007_invites.sql`, `0008_password_resets.sql` | Links and their functions |
| `apps/api/src/auth/password.ts` | Hash and verify, and the password rule |
| `apps/api/src/auth/hashing-limit.ts` | At most 2 hashes at once, and a short queue |
| `apps/api/src/auth/token.ts` | Create and hash 256-bit tokens |
| `apps/api/src/auth/session.ts` | Session store and the cookie |
| `apps/api/src/auth/access.guard.ts` | `@Access(...)`, origin, session and role checks |
| `apps/api/src/auth/auth.controller.ts` | The four `/auth` routes |
| `apps/api/src/members/` | Organization, members, invites and password resets |
| `apps/api/src/http/input.ts` | Reads and checks small JSON bodies |
| `apps/api/src/operator/main.ts` | `invite-admin` and `reset-password` |
| `scripts/smoke-login.mjs` | The proof on the running stack (`pnpm smoke:login`) |

---

### Task 1: Accounts, sessions and memberships in the database

**Files:**
- Create: `apps/api/migrations/0006_accounts.sql`
- Modify: `apps/api/src/database/schema.ts`, `apps/api/test/isolation/protection-rules.ts`, `protection-rules.test.ts`, `fixtures.ts`, `apps/api/migrations/README.md`
- Test: `apps/api/test/database/accounts.test.ts`

**Interfaces (produces):**

| Table | Columns | API grants |
|---|---|---|
| `identity.users` | `id`; `email` (unique, stored trimmed and lower-case, checked, at most 254); `name` (1 to 80); `password_hash`; `created_at` | none |
| `identity.sessions` | `id`; `user_id` → users; `token_hash` (32 bytes, unique); `active_organization_id` → `organizations`, `on delete set null`; `created_at`; `last_used_at` | none |
| `identity.login_attempts` | `email_hash` (32 bytes, primary key); `count`; `window_start` | none |
| `organization_members` | `id`; `organization_id`; `user_id` → `identity.users`; `role` (`viewer`, `engineer`, `admin`); `created_at`; unique (`organization_id`, `user_id`) | select, update (`role`), delete |

Functions for `opspilot_api`. Hashes are `bytea`. Emails are passed as text, and only the database trims, lower-cases and hashes them, so there is one rule:

| Function | Result |
|---|---|
| `app.count_login_attempt(email)` | Seconds to wait, 0 when allowed. Counts in the same statement, and removes expired rows without waiting for locked ones |
| `app.find_login(email)` | `user_id`, `password_hash` |
| `app.create_session(user_id, password_hash, token_hash)` | `true` if the password hash is still the current one. Clears the attempts and the user's expired sessions. The active organization is the oldest membership |
| `app.find_session(token_hash)` | `user_id`, `email`, `name`, `organization_id`, `organization_name`, `role`. The last three are read from the live membership, so null after a removal. Applies both expiry limits, and updates `last_used_at` at most once a minute |
| `app.list_organizations(token_hash)` | `id`, `name`, `role` |
| `app.switch_organization(token_hash, organization_id)` | `true` if the user is a member there |
| `app.end_session(token_hash)` | nothing |
| `app.list_members()` | Members of `app.current_org_id()` only, with email and name |

To read across organizations, the owner gets **select** policies on `organizations` and `organization_members`. Writes keep the tenant policy: a function that writes a tenant table first sets `app.org_id` from the row it found. Check that every operator query on these tables filters by organization itself.

- [ ] **Step 1: Write the failing tests**

```ts
// protection-rules.test.ts, each against a deliberately broken database
test('reports a table in identity that an app role can read', ...)
test('reports a table outside identity without organization_id', ...)      // the exemption is only for the listed tables
test('reports an app role that may use the identity schema', ...)

// accounts.test.ts, connected as opspilot_api
test('stores one account for an email in any capitals', ...)
test('refuses the 11th attempt in 15 minutes, and allows one after the window', ...)
test('lets exactly 10 of 30 parallel attempts through', ...)
test('creates no session when the password changed after it was checked', ...)
test('finds a session until 12 idle hours or 7 days in total', ...)         // times moved by the admin connection
test('shows a changed role, and no organization after a removal', ...)      // same session, next lookup
test('switches only to an organization the user belongs to', ...)
test('lists only the current organization’s members', ...)
test('the worker role can run none of these functions', ...)                // 42501
```

- [ ] **Step 2: Run them**

Run: `pnpm db:test && pnpm --filter @opspilot/api test test/database/accounts.test.ts test/isolation`
Expected: FAIL, because the tables and functions do not exist.

- [ ] **Step 3: Write the migration and the new protection rule**

The rule: a table named in `GLOBAL_TABLES` (the three above) may lack `organization_id`, but must still have RLS enabled and forced, and app roles must have **no** privilege on it and no usage on its schema. Add the exceptions with reasons, the `organization_members` fixture, and a "Data that spans organizations" section in the migration guide.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(db): add accounts, sessions and memberships"
```

---

### Task 2: Login, sessions and the access guard

**Files:**
- Create: `apps/api/src/auth/*`, `apps/api/src/http/input.ts`
- Modify: `app.module.ts`, `config.ts`, `http/configure-app.ts`, `health.controller.ts`, `ingestion.controller.ts`, `docker-compose.yml`, `.env.example`, `test/test-app.ts`
- Test: `apps/api/test/auth/password.test.ts`, `login.test.ts`, `access.test.ts`

**Interfaces:**
- Consumes: Task 1's functions.
- Produces:
  - `hashPassword(password: string): Promise<string>`, `verifyPassword(password: string, stored: string): Promise<boolean>`, `readPassword(value: unknown): string`
  - `createToken(): { token: string; hash: Buffer }`, `hashToken(token: string): Buffer | null` (null when it is not shaped like a token)
  - `type Role = 'viewer' | 'engineer' | 'admin'`
  - `Access`: decorator taking `'public' | 'credential' | 'signed-in' | Role`
  - `SessionRequest`: a request with `session: { userId; email; name; organizationId: string | null; organizationName: string | null; role: Role | null }`
  - `test/test-app.ts`: `signIn(http, email, password)`, which returns the cookie, and `addMember(organizationId, role)`, which creates a user for tests
  - `AppConfig.webOrigin`, from `WEB_ORIGIN` (default `http://localhost:3000`; anything that is not exactly an origin stops the start)

- [ ] **Step 1: Write the failing tests**

```ts
// password.test.ts
test('accepts the right password and refuses any other', ...)
test('gives two different hashes for the same password', ...)
test('refuses 11 and 129 characters, and accepts 12 and 128', ...)
test('verifies a hash made with other cost settings', ...)

// login.test.ts
test('sets a cookie that is HttpOnly, Secure, SameSite=Lax and for /', ...)
test('gives the same answer for a wrong password and an unknown email', ...)   // same status and body, one password check each
test('answers 429 with Retry-After after 10 attempts, even with the right password', ...)
test('me lists every organization with its role', ...)
test('switching the organization changes the role that applies', ...)
test('the old cookie is refused after logout', ...)
test('prints no password, cookie or email, also when the database fails', ...)

// access.test.ts, with a test controller that has one route per access level
test.each(MATRIX)('%s on a route for %s gives %i', ...)      // nobody, viewer, engineer, admin × signed-in, viewer, engineer, admin
test('refuses a route that declares no access', ...)          // 403, also for an admin
test('every real route declares its access, and credential routes use CredentialGuard', ...)
test('refuses a change with a missing or foreign Origin, but not a read', ...)
test('ingestion needs no Origin and ignores a session cookie', ...)
test('a user without an organization can sign in, and gets no_active_organization elsewhere', ...)
```

- [ ] **Step 2: Run them.** Run: `pnpm --filter @opspilot/api test test/auth`. Expected: FAIL.

- [ ] **Step 3: Implement**

- The guard is global (`APP_GUARD`). Its order: declared access, origin (for anything but `GET` and `HEAD`), session, active organization, role. Roles are ranked, so an admin can do what an engineer can.
- Login order: count the attempt, find the account, check the password (against a fixed hash with the same cost when there is no account), create the session.
- The guard removes the cookie header from the request after reading it, as `takeKey` does for credentials. On every route it leaves the hash of the presented session token as `request.sessionHash: Buffer | null`. On a public route it does not look the session up. Accepting an invite needs this.
- Every response gets `Cache-Control: no-store`.
- Mark the health routes `public` and the ingestion routes `credential`.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass, including every older ingestion and health test.

```bash
git add apps docker-compose.yml .env.example && git commit -m "feat(api): add login, sessions and roles"
```

---

### Task 3: Organization, members and invites

**Files:**
- Create: `apps/api/migrations/0007_invites.sql`, `apps/api/src/members/members.module.ts`, `organization.controller.ts`, `members.controller.ts`, `invites.controller.ts`, `members.service.ts`, `invites.service.ts`
- Modify: `schema.ts`, `fixtures.ts`, `protection-rules.ts`, `app.module.ts`, `operator/main.ts`
- Test: `apps/api/test/members/members.test.ts`, `invites.test.ts`, `test/operator/operator.test.ts`

**Interfaces:**
- Consumes: Task 2's guard, tokens, passwords and test helpers.
- Produces:
  - Table `invites`: `organization_id`, `email`, `role`, `token_hash` (unique), `created_by` → `identity.users` (null for the operator), `expires_at`, `accepted_at`, `replaced_at`, `created_at`. At most one open invite per organization and email. The API may insert, select everything **except `token_hash`**, and update `replaced_at`.
  - `app.find_invite(token_hash)`: `email`, `has_account`, only for a usable invite
  - `app.accept_invite_as_new_user(token_hash, name, password_hash, session_hash)` and `app.accept_invite_as_user(token_hash, session_hash)`: a text result, `ok` or an error code from the API table
  - `createInvite(tenants, input: { organizationId; email; role; createdBy: string | null }): Promise<{ id; token; expiresAt }>`
  - `invite-admin --organization <id> --email <email>`, which prints the token

- [ ] **Step 1: Write the failing tests**

```ts
// members.test.ts
test.each(ROUTES)('%s %s: only an admin may', ...)               // viewer and engineer get 403
test('every role reads the organization, only an admin renames it', ...)
test('lists only the active organization’s members', ...)
test('gives 404 for a member of another organization, an unknown ID and a malformed one', ...)
test('a removed member’s next request is refused', ...)
test('refuses to demote or remove the last admin', ...)
test('keeps one admin when two remove each other at once', ...)   // 20 rounds

// invites.test.ts
test('a new person sets a name and password, and is signed in with the invited role', ...)
test('an existing account must sign in, and its password stays the same', ...)
test('refuses to join with another account', ...)                 // 403 wrong_account
test('works once, also when used 10 times at the same moment', ...)
test('refuses an invite that is 72 hours old, replaced, or from someone who is no longer an admin', ...)
test('two organizations invite the same new email at once: one account, no password overwritten', ...)
test('checks the link before it hashes a password', ...)
test('creating an invite does not tell whether the email has an account', ...)

// operator.test.ts
test('invite-admin gives a token that makes the first admin', ...)
test('invite-admin refuses an unknown organization, and never repeats a wrong argument', ...)
```

- [ ] **Step 2: Run them.** Run: `pnpm db:test && pnpm --filter @opspilot/api test test/members test/operator`. Expected: FAIL.

- [ ] **Step 3: Implement**

- Changing or removing a member first locks the organization's row, then counts the other admins.
- Accepting locks the invite row, then the user row. Task 4 depends on that user lock.
- When the email has no account, a name and password are required, whoever is signed in, and the new session replaces the cookie. When it has one, any name or password in the body is ignored, the current session stays, and its active organization becomes the one joined.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(api): manage members and invites"
```

---

### Task 4: Safe password resets

**Files:**
- Create: `apps/api/migrations/0008_password_resets.sql`, `apps/api/src/members/password-resets.controller.ts`, `password-resets.service.ts`
- Modify: `protection-rules.ts`, `members.module.ts`, `operator/main.ts`
- Test: `apps/api/test/members/password-resets.test.ts`, `test/operator/operator.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces:
  - Table `identity.password_resets`: `user_id`, `token_hash` (unique), `organization_id` and `issued_by` (both null for the operator), `expires_at`, `used_at`, `created_at`. It joins `GLOBAL_TABLES`.
  - `app.issue_password_reset(member_id, issued_by, token_hash)`: `ok`, `not_found` or `operator_reset_required`. Works only on members of `app.current_org_id()`.
  - `app.check_password_reset(token_hash)` and `app.use_password_reset(token_hash, password_hash)`: `true` if the link is usable
  - `reset-password --email <email>`, which prints the token

- [ ] **Step 1: Write the failing tests**

```ts
test('sets the new password, and the old one stops working', ...)
test('ends every session of that user, in all browsers', ...)
test('works once, and a second open link for the same user dies with it', ...)
test('refuses a link after 24 hours', ...)
test('an admin cannot reset a user who is also in another organization', ...)      // 409
test('a link stops working when the user joins another organization', ...)
test('a link used while the user joins another organization never leaves both done', ...)   // 20 rounds
test('a link stops working when its admin is demoted or removed, or the user is', ...)
test('an admin of another organization gets 404', ...)
test('viewer and engineer get 403', ...)
test('a login that was being checked during the reset gets no session', ...)
test('the operator can reset a user in several organizations', ...)
test('clears the login limit', ...)
```

- [ ] **Step 2: Run them.** Run: `pnpm db:test && pnpm --filter @opspilot/api test test/members test/operator`. Expected: FAIL.

- [ ] **Step 3: Implement**

`use_password_reset` locks the user row first, then checks the link and the memberships again, then changes the password, marks all open links of that user as used, and deletes their sessions, in one transaction. "Usable" is one shared SQL condition, so issuing, checking and using cannot drift apart.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`. Expected: all pass.

```bash
git add apps && git commit -m "feat(api): reset passwords safely"
```

---

### Task 5: Proof on the running stack

**Files:**
- Create: `scripts/smoke-login.mjs`
- Modify: `scripts/stack.mjs`, `package.json`, `README.md`, `docs/TRACKER.md`

**Interfaces:**
- Consumes: everything above, and the helpers in `scripts/stack.mjs`.
- Produces: `pnpm smoke:login`.

- [ ] **Step 1: Extend the clean-up**

`removalSql` also deletes the organization's invites, reset links and memberships, then the users that this leaves without any organization **and that were members of it**. `countRows` covers the new tables. A user who also belongs to another organization is kept.

- [ ] **Step 2: Write the script**

1. Create two organizations, and an admin for each through `invite-admin`.
2. The first admin invites an engineer and a viewer, who accept and sign in.
3. Check that each role gets exactly what it may, and that nobody sees the other organization.
4. Reset the viewer's password: the old session and password stop working, the new password works.
5. Add the engineer to the second organization. The first admin's reset is then refused.
6. Check that no password, token, cookie or email of the run is in any container's log.
7. Remove everything it created, and print `PASS` or `FAIL` per check.

- [ ] **Step 3: Verify on the running stack**

Back up the development database first. Run: `pnpm stack:up`, then `pnpm smoke`, `pnpm smoke:ingest`, `pnpm smoke:login`, `pnpm demo`.
Expected: migrations `0006` to `0008` applied, only `PASS` lines, and the same rows in the development database as before.
Then break one thing at a time on a copy (skip the sole-organization check, the origin check, the session deletion). Expected: the tests or the script fail each time.

- [ ] **Step 4: Document, verify, commit, review, then mark the phase**

README: "Sign in" with the operator commands and example requests, and `WEB_ORIGIN`. Run: `pnpm check`. Expected: all pass.

```bash
git add . && git status --short   # confirm no .env file is staged
git commit -m "feat: prove login and roles on the running stack"
```

After the final review and its fixes, set Phase 5 to 🟢 in `docs/TRACKER.md` with its proof.

## Left for later phases

- **Phase 6:** audit entries, including for the changes built here.
- **Phase 11:** the AI setting in `PATCH /organization`.
- **Phase 12:** the login, invite and reset pages; how the browser reaches the API; a list of open invites; changing your own password; generated API types.
- **Phase 15:** a login limit per network address in the reverse proxy.
- **Before outside customers:** email delivery and proven email addresses, MFA or SSO, and a check against known leaked passwords.
