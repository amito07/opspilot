import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { CAPABILITIES } from '../../src/credentials/capabilities.js'
import { createKey } from '../../src/credentials/credential-key.js'
import { configureApp } from '../../src/http/configure-app.js'
import { addMember, type Http, queryAsAdmin, signIn, startApp, WEB_ORIGIN } from '../test-app.js'
import { newSender, type Sender } from './sender.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

const connect = (key: string) => http.post('/v1/integrations/test').set('Authorization', `Bearer ${key}`)

const answerFor = ({ serviceId, environmentId }: Sender, capabilities: readonly string[]) => ({
  service: { id: serviceId, name: 'payment-service' },
  environment: { id: environmentId, name: 'production' },
  capabilities,
})

test.each(CAPABILITIES)('tells a sender with only %s what its key is for', async (capability) => {
  const sender = await newSender({ capabilities: [capability] })
  await connect(sender.key).expect(200, answerFor(sender, [capability]))
  await connect(sender.key).send({}).expect(200, answerFor(sender, [capability]))
})

test('works with a used-up limit, and stores no telemetry', async () => {
  const sender = await newSender()
  await queryAsAdmin(
    `insert into ingestion_usage (organization_id, credential_id, window_start, records, last_used_at)
     values ($1, $2, date_trunc('minute', now()) + interval '1 minute', 6000, now())`,
    [sender.organizationId, sender.credentialId],
  )
  await connect(sender.key).expect(200, answerFor(sender, CAPABILITIES))
  for (const table of ['application_logs', 'metric_samples']) {
    expect(await queryAsAdmin(`select id from ${table} where organization_id = $1`, [sender.organizationId])).toEqual([])
  }
})

test('refuses a key that does not work, and a person who is signed in', async () => {
  const expired = await newSender({ expiresAt: new Date(Date.now() - 1000) })
  const revoked = await newSender()
  await queryAsAdmin('update integration_credentials set revoked_at = now() where id = $1', [revoked.credentialId])
  for (const key of [createKey().key, 'x', expired.key, revoked.key]) {
    expect((await connect(key).expect(401)).body).toMatchObject({ error: { code: 'invalid_credential' } })
  }
  const user = await addMember(revoked.organizationId, 'admin')
  const cookie = await signIn(http, user.email, user.password)
  await http.post('/v1/integrations/test').set('Cookie', cookie).set('Origin', WEB_ORIGIN).expect(401)
})

test.each([[{ records: [] }], [[]], [{ organizationId: 'x' }]])('takes no fields: %j', async (body) => {
  const { key } = await newSender()
  await connect(key).send(body).expect(400)
})
