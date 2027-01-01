import type { NestExpressApplication } from '@nestjs/platform-express'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { configureApp } from '../../src/http/configure-app.js'
import { log, metric, newSender, send } from '../ingestion/sender.js'
import { addMember, addOrganization, type Http, queryAsAdmin, signIn, startApp } from '../test-app.js'

let app: NestExpressApplication
let http: Http

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp))
})

afterAll(async () => {
  await app.close()
})

async function viewerOf(organizationId: string): Promise<string> {
  const user = await addMember(organizationId, 'viewer')
  return signIn(http, user.email, user.password)
}

const health = (cookie: string, serviceId: string) => http.get(`/v1/services/${serviceId}/health`).set('Cookie', cookie)

test('shows the last contact and the rejected records of each environment', async () => {
  const sender = await newSender()
  const { organizationId, serviceId, environmentId } = sender
  await queryAsAdmin(`insert into service_environments (organization_id, service_id, name) values ($1, $2, 'staging')`, [
    organizationId,
    serviceId,
  ])
  const cookie = await viewerOf(organizationId)
  await send(http, sender.key, 'logs', [log(), log({ severity: 'planted' })]).expect(202)
  await send(http, sender.key, 'metrics', [metric({ value: 'planted' })]).expect(202)

  const body = (await health(cookie, serviceId).expect(200)).body as unknown
  const time = expect.stringMatching(/^\d{4}-.*Z$/) as string
  const seen = { count: 1, firstSeenAt: time, lastSeenAt: time }
  expect(body).toEqual({
    environments: [
      {
        id: environmentId,
        name: 'production',
        activeCredentials: 1,
        lastContactAt: time,
        rejections: expect.arrayContaining([
          { source: 'logs', reason: 'invalid_severity', field: 'severity', ...seen },
          { source: 'metrics', reason: 'invalid_value', field: 'value', ...seen },
        ]) as unknown,
      },
      { id: expect.any(String) as string, name: 'staging', activeCredentials: 0, lastContactAt: null, rejections: [] },
    ],
  })
  expect(JSON.stringify(body)).not.toContain('planted')
})

test('counts only the credentials that still work, but remembers what the others sent', async () => {
  const sender = await newSender()
  const { organizationId, serviceId } = sender
  await newSender({ organizationId })
  await send(http, sender.key, 'logs', [log()]).expect(202)
  await queryAsAdmin('update integration_credentials set revoked_at = now() where id = $1', [sender.credentialId])
  const body = (await health(await viewerOf(organizationId), serviceId).expect(200)).body as unknown
  expect(body).toMatchObject({ environments: [{ activeCredentials: 1, lastContactAt: expect.any(String) as string }] })
  await queryAsAdmin(
    `update integration_credentials set created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
     where organization_id = $1 and revoked_at is null`,
    [organizationId],
  )
  const later = await health(await viewerOf(organizationId), serviceId).expect(200)
  expect(later.body).toMatchObject({ environments: [{ activeCredentials: 0, lastContactAt: expect.any(String) as string }] })
})

test('does not show the service of another organization', async () => {
  const { serviceId } = await newSender()
  const { id } = await addOrganization()
  await health(await viewerOf(id), serviceId).expect(404)
})
