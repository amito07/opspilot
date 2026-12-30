import { Client } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createOrganization, type Organization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

const admin = new Client({ connectionString: testUrls.admin })
let organization: Organization

beforeAll(async () => {
  await admin.connect()
  organization = await createOrganization(admin, fixtures)
})

afterAll(async () => {
  await admin.end()
})

test.each([
  ['a title of 201 characters with its spaces', 'incidents', 'title', ` ${'x'.repeat(200)}`],
  ['a title of only spaces', 'incidents', 'title', '   '],
  ['incident number 0', 'incidents', 'number', 0],
  ['an empty comment', 'incident_comments', 'body', ''],
  ['a comment of 4001 characters', 'incident_comments', 'body', 'x'.repeat(4001)],
  ['an empty idempotency key', 'investigations', 'idempotency_key', ''],
  ['an idempotency key with a space', 'investigations', 'idempotency_key', 'a b'],
  ['an idempotency key with a line break at its end', 'investigations', 'idempotency_key', 'a\n'],
  ['an idempotency key of 201 characters', 'investigations', 'idempotency_key', 'x'.repeat(201)],
  ['an unknown decision', 'hypothesis_reviews', 'decision', 'maybe'],
  ['an empty review note', 'hypothesis_reviews', 'note', ''],
  ['a review note of 2001 characters', 'hypothesis_reviews', 'note', 'x'.repeat(2001)],
  ['evidence of no records', 'investigation_evidence', 'record_count', 0],
  ['position 0', 'investigation_hypotheses', 'position', 0],
  ['schema version 0', 'investigation_reports', 'schema_version', 0],
  ['report content that is not an object', 'investigation_reports', 'content', '[]'],
])('refuses %s', async (_name, table, column, value) => {
  const change = admin.query(`update ${table} set ${column} = $1 where id = $2`, [value, organization.rows[table]])
  await expect(change).rejects.toMatchObject({ code: '23514' })
})
