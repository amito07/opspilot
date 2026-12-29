import { Client } from 'pg'
import { expect, test } from 'vitest'
import { createOrganization } from '../isolation/checks.js'
import { fixtures } from '../isolation/fixtures.js'
import { testUrls } from '../test-database.js'

test('a hypothesis cannot use evidence from another investigation of its organization', async () => {
  const admin = new Client({ connectionString: testUrls.admin })
  await admin.connect()
  try {
    const { id, rows } = await createOrganization(admin, fixtures)
    const other = await admin.query<{ investigation_id: string; evidence_id: string }>(
      `with investigation as (
         insert into investigations (organization_id, incident_id) values ($1, $2) returning organization_id, id
       )
       insert into investigation_evidence
         (organization_id, investigation_id, label, source, summary, query, source_ids, record_count)
       select organization_id, id, 'E1', 'logs', 'Other', '{}', '{}', 1 from investigation
       returning investigation_id, id as evidence_id`,
      [id, rows.incidents],
    )
    const { investigation_id: otherInvestigation, evidence_id: otherEvidence } = other.rows[0]!
    // Whichever of the two investigations the row names, one of its foreign keys refuses it.
    for (const investigation of [rows.investigations, otherInvestigation]) {
      const link = admin.query(
        `insert into hypothesis_evidence (organization_id, investigation_id, hypothesis_id, evidence_id, relation)
         values ($1, $2, $3, $4, 'supports')`,
        [id, investigation, rows.investigation_hypotheses, otherEvidence],
      )
      await expect(link).rejects.toMatchObject({ code: '23503' })
    }
  } finally {
    await admin.end()
  }
})
