import { type CanActivate, Controller, Get, Post, Req, RequestMethod, type Type } from '@nestjs/common'
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js'
import { MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Pool } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { Access, type PublicRequest, type SessionRequest } from '../../src/auth/access.guard.js'
import type { Role } from '../../src/auth/session.js'
import { hashToken } from '../../src/auth/token.js'
import { CredentialGuard } from '../../src/credentials/credential.guard.js'
import { TenantDatabase } from '../../src/database/tenant-database.js'
import { configureApp } from '../../src/http/configure-app.js'
import { createCredential, createOrganization } from '../../src/operator/operator.js'
import { randomName } from '../isolation/fixtures.js'
import { addMember, addUser, type Http, queryAsAdmin, signIn, startApp, WEB_ORIGIN } from '../test-app.js'
import { testUrls } from '../test-database.js'
import { ROUTES } from './routes.js'

@Controller('access')
class AccessController {
  @Get('public')
  @Access('public')
  open(@Req() { sessionHash, headers, rawHeaders }: PublicRequest) {
    return { sessionHash: sessionHash?.toString('hex') ?? null, cookie: headers.cookie ?? null, rawHeaders }
  }

  @Get('signed-in')
  @Access('signed-in')
  signedIn(@Req() { session }: SessionRequest) {
    return session
  }

  @Get('viewer')
  @Access('viewer')
  viewer() {}

  @Get('engineer')
  @Access('engineer')
  engineer() {}

  @Get('admin')
  @Access('admin')
  admin() {}

  @Get('undeclared')
  undeclared() {}

  @Post('public')
  @Access('public')
  changePublic() {}

  @Post('viewer')
  @Access('viewer')
  change() {}
}

const operatorPool = new Pool({ connectionString: testUrls.migrator })
const operator = new TenantDatabase(operatorPool)
const cookies: Record<string, string> = { nobody: '' }

let app: NestExpressApplication
let http: Http
let organizationId: string

beforeAll(async () => {
  ;({ app, http } = await startApp(configureApp, [AccessController]))
  organizationId = await createOrganization(operator, randomName())
  for (const role of ['viewer', 'engineer', 'admin'] as const) cookies[role] = await signInAs(role)
})

afterAll(async () => {
  await Promise.all([app.close(), operatorPool.end()])
})

async function signInAs(role: Role): Promise<string> {
  const { email, password } = await addMember(organizationId, role)
  return signIn(http, email, password)
}

function get(route: string, cookie = '') {
  return http.get(`/access/${route}`).set('Cookie', cookie)
}

function errorBody(code: string) {
  return { error: { code, message: expect.any(String) as string } }
}

const MATRIX: [who: string, access: string, status: number][] = [
  ['nobody', 'signed-in', 401],
  ['nobody', 'viewer', 401],
  ['nobody', 'engineer', 401],
  ['nobody', 'admin', 401],
  ['viewer', 'signed-in', 200],
  ['viewer', 'viewer', 200],
  ['viewer', 'engineer', 403],
  ['viewer', 'admin', 403],
  ['engineer', 'signed-in', 200],
  ['engineer', 'viewer', 200],
  ['engineer', 'engineer', 200],
  ['engineer', 'admin', 403],
  ['admin', 'signed-in', 200],
  ['admin', 'viewer', 200],
  ['admin', 'engineer', 200],
  ['admin', 'admin', 200],
]

test.each(MATRIX)('%s on a route for %s gives %i', async (who, access, status) => {
  const response = await get(access, cookies[who]).expect(status)
  if (status === 401) expect(response.body).toEqual(errorBody('not_signed_in'))
  if (status === 403) expect(response.body).toEqual(errorBody('forbidden'))
})

test('refuses a route that declares no access', async () => {
  for (const cookie of Object.values(cookies)) {
    expect((await get('undeclared', cookie).expect(403)).body).toEqual(errorBody('forbidden'))
  }
})

test('every real route declares its access, and credential routes use CredentialGuard', () => {
  const reflector = new Reflector()
  const found: Record<string, string | undefined> = {}
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      const controller = metatype as Type<unknown>
      if (controller === AccessController) continue
      const prototype = controller.prototype as Record<string, () => unknown>
      for (const name of new MetadataScanner().getAllMethodNames(prototype)) {
        const targets: [() => unknown, Type<unknown>] = [prototype[name]!, controller]
        const path = Reflect.getMetadata(PATH_METADATA, targets[0]) as string | undefined
        if (path === undefined) continue
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, targets[0]) as RequestMethod]
        const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string
        const route = `${method} ${prefix.replace(/\/$/, '')}/${path}`.replace(/\/+$/, '')
        found[route] = reflector.getAllAndOverride(Access, targets)

        const guards = targets.flatMap(
          (target) => (Reflect.getMetadata(GUARDS_METADATA, target) ?? []) as Type<CanActivate>[],
        )
        expect(guards.includes(CredentialGuard), route).toBe(found[route] === 'credential')
      }
    }
  }
  expect(found).toEqual(ROUTES)
})

test('refuses a change with a missing or foreign Origin, but not a read', async () => {
  const change = (route: string, origin?: string) => {
    const request = http.post(`/access/${route}`).set('Cookie', cookies.admin!)
    return origin === undefined ? request : request.set('Origin', origin)
  }
  for (const route of ['public', 'viewer']) {
    await change(route, WEB_ORIGIN).expect(201)
    for (const origin of [undefined, 'null', 'https://evil.test', `${WEB_ORIGIN}.evil.test`, WEB_ORIGIN.toUpperCase()]) {
      expect((await change(route, origin).expect(403)).body).toEqual(errorBody('origin_not_allowed'))
    }
  }
  await get('viewer', cookies.admin).set('Origin', 'https://evil.test').expect(200)
  await http.head('/access/viewer').set('Cookie', cookies.admin!).expect(200)
})

test('ingestion needs no Origin and ignores a session cookie', async () => {
  const key = await createCredential(operator, {
    organizationId,
    service: 'payment-service',
    environment: 'production',
    capabilities: ['logs'],
  })
  const records = [{ timestamp: new Date().toISOString(), severity: 'error', message: 'timeout' }]
  const send = () => http.post('/v1/ingestion/logs').set('Cookie', cookies.admin!).send({ records })
  await send().set('Authorization', `Bearer ${key}`).set('Origin', 'https://evil.test').expect(202)
  expect((await send().expect(401)).body).toEqual(errorBody('invalid_credential'))
})

test('a user without an organization can sign in, and gets no_active_organization elsewhere', async () => {
  const user = await addUser()
  const cookie = await signIn(http, user.email, user.password)
  expect((await get('signed-in', cookie).expect(200)).body).toEqual({
    userId: user.id,
    email: user.email,
    name: user.name,
    organizationId: null,
    organizationName: null,
    role: null,
  })
  expect((await get('viewer', cookie).expect(403)).body).toEqual(errorBody('no_active_organization'))
})

test('a changed role and a removal apply to the next request', async () => {
  const user = await addMember(organizationId, 'admin')
  const cookie = await signIn(http, user.email, user.password)
  await get('admin', cookie).expect(200)
  await queryAsAdmin(`update organization_members set role = 'viewer' where user_id = $1`, [user.id])
  expect((await get('admin', cookie).expect(403)).body).toEqual(errorBody('forbidden'))
  await queryAsAdmin('delete from organization_members where user_id = $1', [user.id])
  expect((await get('viewer', cookie).expect(403)).body).toEqual(errorBody('no_active_organization'))
})

test('leaves only the hash of the session token on the request, also on a public route', async () => {
  const token = cookies.admin!.split('=')[1]!
  const response = await get('public', cookies.admin).expect(200)
  expect(response.body).toEqual({ sessionHash: hashToken(token)!.toString('hex'), cookie: null, rawHeaders: [] })
  expect((await get('public').expect(200)).body).toMatchObject({ sessionHash: null })
})

test('refuses a page that shows another organization than the active one, before it looks at the role', async () => {
  const from = (role: string, path: string, organization: string) =>
    http.get(path).set('Cookie', cookies[role]!).set('X-Organization-Id', organization)
  await from('viewer', '/access/viewer', organizationId).expect(200)
  for (const path of ['/access/viewer', '/access/admin']) {
    const response = await from('viewer', path, '01900000-0000-7000-8000-00000000000b').expect(409)
    expect(response.body).toMatchObject({ error: { code: 'organization_changed' } })
  }
  // Needed to find out what changed, and to switch.
  await from('viewer', '/access/signed-in', 'planted').expect(200)
})
