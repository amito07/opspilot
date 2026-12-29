import { Client } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { SETUP_LOCK_ID } from '../../src/database/setup.js'
import { testUrls, urlsFor } from '../test-database.js'
import { findUnprotected } from './protection-rules.js'

const client = new Client({ connectionString: testUrls.admin })

beforeAll(async () => {
  await client.connect()
})

afterAll(async () => {
  await client.end()
})

test('every table in the database is protected', async () => {
  expect(await findUnprotected(client)).toEqual([])
})

const SCOPED = 'organization_id = app.current_org_id()'
/** A table that is protected except for whatever policies follow. */
const GUARDED = `create table bad (organization_id uuid not null);
  alter table bad enable row level security; alter table bad force row level security;`
const LEAK = 'bad: policy leak does not limit rows to the current organization'
/** A table outside `public` that looks protected but lets the API role read every row. */
const OUTSIDE_PUBLIC = `create schema billing; create table billing.bad (id uuid, secret text);
  alter table billing.bad enable row level security; alter table billing.bad force row level security;
  create policy leak on billing.bad using (true);
  grant usage on schema billing to opspilot_api; grant select on billing.bad to opspilot_api`

/** What `findUnprotected` says after running `sql`, which is then rolled back. */
async function problemsAfter(sql: string): Promise<string[]> {
  await client.query('begin')
  try {
    await client.query(sql)
    return await findUnprotected(client)
  } finally {
    await client.query('rollback')
  }
}

// Each case is rolled back. A case may lock at most one existing table against writes: the other test
// files write to several, and holding two could deadlock with them.
test.each([
  [
    'no RLS',
    'create table bad (id uuid, organization_id uuid not null); grant select on bad to opspilot_api',
    'bad: row-level security is not enabled',
  ],
  [
    'RLS not forced',
    `create table bad (id uuid, organization_id uuid not null); alter table bad enable row level security;
     grant select on bad to opspilot_api`,
    'bad: row-level security is not forced',
  ],
  [
    'no policy',
    `create table bad (organization_id uuid not null); alter table bad enable row level security;
     grant select on bad to opspilot_api`,
    'bad: row-level security has no policy',
  ],
  [
    'a column grant',
    'create table bad (id uuid, organization_id uuid not null); grant select (id) on bad to opspilot_worker',
    'bad: row-level security is not enabled',
  ],
  [
    'a grant to everyone',
    'create table bad (organization_id uuid not null); grant select on bad to public',
    'bad: row-level security is not enabled',
  ],
  [
    'a partition open to direct queries',
    `create table bad (organization_id uuid not null) partition by list (organization_id);
     alter table bad enable row level security; alter table bad force row level security;
     create policy tenant_isolation on bad using (organization_id = app.current_org_id());
     create table bad_part partition of bad default; grant select on bad_part to opspilot_api`,
    'bad_part: row-level security is not enabled',
  ],
  ['no organization_id', 'create table bad (id uuid)', 'bad: organization_id is missing or nullable'],
  ['nullable organization_id', 'create table bad (organization_id uuid)', 'bad: organization_id is missing or nullable'],
  [
    'simple foreign key',
    'create table bad (organization_id uuid not null, service_id uuid references services(id))',
    'bad: foreign key bad_service_id_fkey does not include organization_id',
  ],
  [
    'a foreign key pairing organization_id with another column',
    `create table bad_parent (organization_id uuid not null, id uuid not null, unique (organization_id, id));
     create table bad (organization_id uuid not null, parent_id uuid not null,
       foreign key (parent_id, organization_id) references bad_parent (organization_id, id))`,
    'bad: foreign key bad_parent_id_organization_id_fkey does not include organization_id',
  ],
  [
    'a second reference to organizations',
    'create table bad (organization_id uuid not null, partner_id uuid references organizations(id))',
    'bad: foreign key bad_partner_id_fkey does not include organization_id',
  ],
  ['truncate', 'grant truncate on services to opspilot_worker', 'services: opspilot_worker has TRUNCATE'],
  ['trigger for everyone', 'grant trigger on services to public', 'services: opspilot_api has TRIGGER'],
  ['maintain', 'grant maintain on services to opspilot_api', 'services: opspilot_api has MAINTAIN'],
  [
    'references on a column',
    'grant references (id) on services to opspilot_api',
    'services: opspilot_api has REFERENCES',
  ],
  [
    'ownership',
    'create table bad (organization_id uuid not null); alter table bad owner to opspilot_api',
    'opspilot_api owns table bad',
  ],
  [
    'view',
    'create view bad as select * from services; grant select on bad to opspilot_api',
    'bad: opspilot_api can access a view',
  ],
  [
    'materialized view',
    'create materialized view bad as select * from services; grant select (id) on bad to opspilot_worker',
    'bad: opspilot_worker can access a materialized view',
  ],
  [
    'access to the migrations schema',
    `grant usage on schema migrations to opspilot_api;
     grant select on migrations.kysely_migration to opspilot_api`,
    'migrations.kysely_migration: row-level security is not enabled',
  ],
  [
    'a table no app role can access yet',
    'create table bad (organization_id uuid not null)',
    'bad: row-level security is not enabled',
  ],
  ['a select policy open to all', `${GUARDED} create policy leak on bad for select using (true)`, LEAK],
  ['an insert policy open to all', `${GUARDED} create policy leak on bad for insert with check (true)`, LEAK],
  ['an update policy open to all', `${GUARDED} create policy leak on bad for update using (true)`, LEAK],
  ['a delete policy open to all', `${GUARDED} create policy leak on bad for delete using (true)`, LEAK],
  [
    'a policy that checks new rows less than old ones',
    `${GUARDED} create policy leak on bad using (${SCOPED}) with check (true)`,
    LEAK,
  ],
  ['a policy widened with "or"', `${GUARDED} create policy leak on bad using (${SCOPED} or true)`, LEAK],
  ['a table outside public', OUTSIDE_PUBLIC, 'billing.bad: an app role can access a table outside public'],
  ['no organization_id outside public', OUTSIDE_PUBLIC, 'billing.bad: organization_id is missing or nullable'],
  [
    'an open policy outside public',
    OUTSIDE_PUBLIC,
    'billing.bad: policy leak does not limit rows to the current organization',
  ],
  [
    'a table in identity that an app role can read',
    'grant select on identity.users to opspilot_api',
    'identity.users: an app role can access a table outside public',
  ],
  [
    'a column in identity that an app role can change',
    'grant update (name) on identity.users to opspilot_worker',
    'identity.users: an app role can access a table outside public',
  ],
  // Only the listed tables may lack organization_id. Neither the name nor the schema alone is enough.
  [
    'a table outside identity without organization_id',
    'create table users (id uuid)',
    'users: organization_id is missing or nullable',
  ],
  [
    'an unlisted table in identity without organization_id',
    'create table identity.bad (id uuid)',
    'identity.bad: organization_id is missing or nullable',
  ],
  [
    'a listed table without forced RLS',
    'alter table identity.login_attempts no force row level security',
    'identity.login_attempts: row-level security is not forced',
  ],
  [
    'an app role that may use the identity schema',
    'grant usage on schema identity to opspilot_worker',
    'opspilot_worker can use schema identity',
  ],
  [
    'an app role that may create in the identity schema',
    'grant create on schema identity to public',
    'opspilot_api can use schema identity',
  ],
  [
    'a security definer function',
    'create function bad() returns bigint language sql security definer return (select count(*) from services)',
    'opspilot_api can execute security definer function bad()',
  ],
  [
    'a security definer function granted to one role',
    `create function bad() returns int language sql security definer return 1;
     revoke execute on function bad() from public; grant execute on function bad() to opspilot_worker`,
    'opspilot_worker can execute security definer function bad()',
  ],
])('reports %s', async (_name, sql, problem) => {
  expect(await problemsAfter(sql)).toContain(problem)
})

// Roles belong to the whole server, and database setup alters them too. Holding the setup lock keeps
// the two apart.
test.each([
  ['BYPASSRLS', 'alter role opspilot_worker bypassrls', 'opspilot_worker has BYPASSRLS'],
  ['superuser', 'alter role opspilot_api superuser', 'opspilot_api is a superuser'],
  [
    'a role an app role can switch to',
    'grant opspilot_migrator to opspilot_api with inherit false, set true',
    'opspilot_api can act as role opspilot_migrator',
  ],
])('reports %s', async (_name, sql, problem) => {
  const server = new Client({ connectionString: urlsFor('postgres').admin })
  await server.connect()
  try {
    await server.query('select pg_advisory_lock($1)', [SETUP_LOCK_ID])
    expect(await problemsAfter(sql)).toContain(problem)
  } finally {
    // Closing the session releases the lock.
    await server.end()
  }
})

test('accepts scoped policies, narrowing policies and functions no app role can run', async () => {
  const problems = await problemsAfter(`${GUARDED}
    create policy read on bad for select using (${SCOPED});
    create policy add on bad for insert with check (${SCOPED});
    create policy change on bad for update using (${SCOPED}) with check (${SCOPED});
    create policy remove on bad for delete using (${SCOPED});
    create policy narrower on bad as restrictive using (false);
    grant select, insert, update, delete on bad to opspilot_api;
    create function bad_definer() returns int language sql security definer return 1;
    revoke execute on function bad_definer() from public`)
  expect(problems).toEqual([])
})
