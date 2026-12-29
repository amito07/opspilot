import { Controller, Get } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import type request from 'supertest'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { Access } from '../../src/auth/access.guard.js'
import { captureOutput, startApp } from '../test-app.js'

@Controller()
@Access('public')
class BrokenController {
  @Get('broken/:id')
  broken() {
    throw Object.assign(new Error('planted-message'), { code: 'XX001', detail: 'planted-detail' })
  }
}

let app: NestExpressApplication
let http: ReturnType<typeof request>

beforeAll(async () => {
  // Without configureApp, because the error format must not depend on it. Only the 415 test needs a parser.
  ;({ app, http } = await startApp((created) => created.useBodyParser('json'), [BrokenController]))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await app.close()
})

test('answers an unexpected error without details, and logs only what is safe', async () => {
  const output = captureOutput()
  const response = await http.get('/broken/planted-id?token=planted-token').expect(500)
  expect(response.body).toEqual({ error: { code: 'internal_error', message: 'Something went wrong' } })
  expect(output.text()).toContain('XX001')
  expect(output.text()).toContain('GET /broken/:id')
  expect(output.text() + response.text).not.toContain('planted')
})

test('answers an unknown path in the error format', async () => {
  const output = captureOutput()
  const response = await http.get('/planted-path?token=planted-token').expect(404)
  expect(response.body).toEqual({ error: { code: 'not_found', message: 'Not found' } })
  expect(output.text() + response.text).not.toContain('planted')
})

test('answers a body it cannot decode as the sender’s mistake', async () => {
  const output = captureOutput()
  const response = await http
    .post('/v1/ingestion/logs')
    .set('Content-Type', 'application/json; charset=planted-charset')
    .send('{}')
    .expect(415)
  expect(response.body).toEqual({
    error: { code: 'unsupported_media_type', message: 'The content type or encoding is not supported' },
  })
  expect(output.text() + response.text.toLowerCase()).not.toContain('planted')
})
