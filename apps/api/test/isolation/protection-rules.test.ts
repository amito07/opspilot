import { Client } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { testUrls } from '../test-database.js'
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
])('reports %s', async (_name, sql, problem) => {
  await client.query('begin')
  try {
    await client.query(sql)
    expect(await findUnprotected(client)).toContain(problem)
  } finally {
    await client.query('rollback')
  }
})
