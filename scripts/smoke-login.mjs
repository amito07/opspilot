// Proves on the running stack that people sign in and can do only what their role allows, that no organization sees
// another, and that a password reset is safe. Start the stack first with `pnpm stack:up`.
// Prints no email, password, token or cookie, and removes what it stored.
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  check,
  checkForLeaks,
  compose,
  countRows,
  createOrganization,
  onlyRows,
  operator,
  readClock,
  readLogs,
  request,
  run,
} from './stack.mjs'

const TOKEN = /^[\w-]{43}$/
const COOKIE = /^(__Host-opspilot_session=([\w-]{43})); Path=\/; HttpOnly; Secure; SameSite=Lax$/

const secrets = new Map()
/** Remembers a value that must not be in any log. The number keeps two with the same name apart. */
function secret(name, value) {
  if (value) secrets.set(`${name} (${secrets.size + 1})`, value)
  return value
}

function newPassword() {
  return secret('a password', randomBytes(16).toString('hex'))
}

function newPerson(name) {
  const email = secret('an email', `${name}-${randomBytes(8).toString('hex')}@example.com`)
  return { name: `Smoke ${name}`, email, password: newPassword(), cookie: undefined, hasAccount: false }
}

// Set in `main`, from the running API.
let webOrigin

/** Sends a request as this person, and keeps the session cookie that comes back, as a browser would. */
async function call(person, method, path, body, origin = webOrigin) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (person?.cookie) headers.Cookie = person.cookie
  if (method !== 'GET' && origin) headers.Origin = origin
  const answer = await request(path, { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const [, cookie, token] = COOKIE.exec(answer.headers.getSetCookie()[0] ?? '') ?? []
  if (cookie && person) {
    person.cookie = cookie
    secret('a session cookie', token)
  }
  return { ...answer, gaveCookie: cookie !== undefined, code: answer.json?.error?.code }
}

function refused(answer, status, code) {
  return answer.status === status && answer.code === code
}

/** Accepts an invite as somebody without an account. */
async function join(person, token) {
  const { name, password } = person
  const { status, gaveCookie } = await call(person, 'POST', `invites/${token}/accept`, { name, password })
  person.hasAccount = status === 200
  return person.hasAccount && gaveCookie
}

/** Without an account, this sends nothing, so the check of the answer fails. The removal would miss the attempt. */
async function logIn(person, password = person.password) {
  if (!person.hasAccount) return {}
  return call(person, 'POST', 'auth/login', { email: person.email, password })
}

async function invite(admin, email, role) {
  const { status, json } = await call(admin, 'POST', 'invites', { email, role })
  const token = secret('an invite token', json?.token)
  return { token, ok: status === 201 && TOKEN.test(token) }
}

async function issueReset(admin, memberId) {
  const answer = await call(admin, 'POST', `members/${memberId}/password-reset`)
  return { ...answer, token: secret('a reset token', answer.json?.token) }
}

async function useReset(token, password) {
  return call(undefined, 'POST', `password-resets/${token}`, { password })
}

/** The active organization and role, and the IDs of all organizations. */
async function whereIs(person) {
  const { json } = await call(person, 'GET', 'auth/me')
  const { id, role } = json?.activeOrganization ?? {}
  return { id, role, all: json?.organizations?.map((organization) => organization.id).sort() }
}

async function isOnlyIn(person, id, role) {
  return isDeepStrictEqual(await whereIs(person), { id, role, all: [id] })
}

/** Member IDs by email. */
async function listMembers(admin) {
  const { json } = await call(admin, 'GET', 'members')
  return new Map(json?.members?.map(({ id, email }) => [email, id]))
}

/** What each role, and somebody who is not signed in, gets on every route that needs a session. */
async function checkRoles({ viewer, engineer, admin }, memberIds) {
  const own = memberIds.get(admin.email)
  const reset = `members/${memberIds.get(viewer.email)}/password-reset`
  const spareEmail = secret('an email', `spare-${randomBytes(8).toString('hex')}@example.com`)
  // The changes keep things as they are, in case one is allowed by mistake. The last admin cannot be removed.
  const routes = [
    { route: 'GET auth/me', expected: [200, 200, 200] },
    { route: 'GET organization', expected: [200, 200, 200] },
    { route: 'PATCH organization', body: { name: 'Login smoke test' }, expected: [403, 403, 200] },
    { route: 'GET members', expected: [403, 403, 200] },
    { route: 'PATCH members/:id', path: `members/${own}`, body: { role: 'admin' }, expected: [403, 403, 200] },
    { route: 'DELETE members/:id', path: `members/${own}`, expected: [403, 403, 409] },
    { route: 'POST invites', body: { email: spareEmail, role: 'viewer' }, expected: [403, 403, 201] },
    { route: 'POST members/:id/password-reset', path: reset, expected: [403, 403, 201] },
  ]
  const people = { 'a viewer': viewer, 'an engineer': engineer, 'an admin': admin }
  for (const [index, [who, person]] of Object.entries(people).entries()) {
    const wrong = await findWrong(routes, person, ({ expected }) => expected[index])
    check(`${who} gets exactly what the role allows${wrong}`, !wrong)
  }
  const wrong = await findWrong(routes, undefined, () => 401)
  check(`somebody who is not signed in gets nothing${wrong}`, !wrong)

  const changes = routes.filter(({ route }) => !route.startsWith('GET'))
  const wrongOrigins = []
  for (const origin of ['https://elsewhere.example', null]) {
    wrongOrigins.push(await findWrong(changes, admin, () => 403, 'origin_not_allowed', origin))
  }
  check(`no change is accepted from another website, or without an origin${wrongOrigins.join('')}`, !wrongOrigins.join(''))
}

/** Names the routes that answered something else. */
async function findWrong(routes, person, expectedStatus, code, origin) {
  const wrong = []
  for (const item of routes) {
    const [method, path] = item.route.split(' ')
    const answer = await call(person, method, item.path ?? path, item.body, origin)
    secret('a link token', answer.json?.token)
    if (answer.status !== expectedStatus(item) || (code && answer.code !== code)) wrong.push(item.route)
  }
  return wrong.length ? `, except at ${wrong.join(', ')}` : ''
}

/** Checks that an admin gets nothing from an organization that they are not in, not even that it exists. */
async function isShutOut(admin, otherId, otherMemberIds) {
  const answers = [await call(admin, 'POST', 'auth/active-organization', { organizationId: otherId })]
  for (const id of otherMemberIds.values()) {
    answers.push(
      await call(admin, 'PATCH', `members/${id}`, { role: 'viewer' }),
      await call(admin, 'DELETE', `members/${id}`),
      await call(admin, 'POST', `members/${id}/password-reset`),
    )
  }
  return otherMemberIds.size > 0 && answers.every((answer) => refused(answer, 404, 'not_found'))
}

async function main(toRemove) {
  const startedAt = await readClock()
  webOrigin = (await compose(['exec', '-T', 'api', 'printenv', 'WEB_ORIGIN'])).stdout.trim()

  const first = await createOrganization('Login smoke test', toRemove)
  const second = await createOrganization('Login smoke test, second', toRemove)
  const [admin, engineer, viewer, otherAdmin] = ['admin', 'engineer', 'viewer', 'other-admin'].map(newPerson)

  for (const [person, organizationId] of [[admin, first], [otherAdmin, second]]) {
    const options = ['--organization', organizationId, '--email', person.email]
    const token = secret('an invite token', await operator(['invite-admin', ...options], TOKEN))
    check(
      `the admin of the ${organizationId === first ? 'first' : 'second'} organization joins with the operator's invite`,
      (await join(person, token)) && (await isOnlyIn(person, organizationId, 'admin')),
    )
  }

  for (const [person, role] of [[engineer, 'engineer'], [viewer, 'viewer']]) {
    const { token, ok } = await invite(admin, person.email, role)
    const joined = ok && (await join(person, token))
    const again = await call(undefined, 'POST', `invites/${token}/accept`, { name: 'Again', password: newPassword() })
    check(`the ${role} joins with an invite, which works only once`, joined && refused(again, 404, 'invalid_link'))
    const login = await logIn(person)
    check(
      `the ${role} signs in`,
      login.status === 200 && login.gaveCookie && (await isOnlyIn(person, first, role)),
    )
  }

  const memberIds = await listMembers(admin)
  const otherMemberIds = await listMembers(otherAdmin)
  const emails = [admin, engineer, viewer].map(({ email }) => email).sort()
  check(
    'each admin sees the members of their own organization only',
    isDeepStrictEqual([...memberIds.keys()].sort(), emails) &&
      isDeepStrictEqual([...otherMemberIds.keys()], [otherAdmin.email]),
  )
  check(
    'neither admin can reach the other organization or its members',
    (await isShutOut(admin, second, otherMemberIds)) && (await isShutOut(otherAdmin, first, memberIds)),
  )
  await checkRoles({ viewer, engineer, admin }, memberIds)

  const reset = await issueReset(admin, memberIds.get(viewer.email))
  const oldPassword = viewer.password
  viewer.password = newPassword()
  check("the admin resets the viewer's password", (await useReset(reset.token, viewer.password)).status === 204)
  check('the reset ended the open session', refused(await call(viewer, 'GET', 'auth/me'), 401, 'not_signed_in'))
  viewer.cookie = undefined
  check('the old password no longer works', refused(await logIn(viewer, oldPassword), 401, 'invalid_login'))
  check('the new password works', (await logIn(viewer)).status === 200 && (await isOnlyIn(viewer, first, 'viewer')))
  check('the reset link works only once', refused(await useReset(reset.token, newPassword()), 404, 'invalid_link'))

  // Issued while the engineer is in one organization only.
  const early = await issueReset(admin, memberIds.get(engineer.email))
  const { token } = await invite(otherAdmin, engineer.email, 'viewer')
  const signedOut = await call(undefined, 'POST', `invites/${token}/accept`, { name: 'Other', password: newPassword() })
  check('an invite for an existing account asks to sign in', refused(signedOut, 409, 'sign_in_required'))
  const accepted = await call(engineer, 'POST', `invites/${token}/accept`, {})
  const joinedBoth = { id: second, role: 'viewer', all: [first, second].sort() }
  check(
    'the engineer joins the second organization, with another role there',
    accepted.status === 200 && isDeepStrictEqual(await whereIs(engineer), joinedBoth),
  )
  const late = await issueReset(admin, memberIds.get(engineer.email))
  check("the first admin can no longer reset the engineer's password", refused(late, 409, 'operator_reset_required'))
  check(
    'a reset link from before no longer works either',
    early.status === 201 && refused(await useReset(early.token, newPassword()), 404, 'invalid_link'),
  )
  check('the engineer still signs in with the same password', (await logIn(engineer)).status === 200)

  // Leaves a counted attempt, which the removal must find.
  check('a wrong password is refused', refused(await logIn(viewer, newPassword()), 401, 'invalid_login'))

  // Short, so that a parser that repeats its input would repeat all of it.
  const broken = await call(undefined, 'POST', 'auth/login', `{"password":${newPassword()}}`)
  check('a malformed body is refused', refused(broken, 400, 'invalid_body'))

  // Three members, who have one session each. Of the links, one invite and one reset come from the check of the roles.
  const expected = {
    organization_members: 3,
    invites: 4,
    'identity.password_resets': 3,
    'identity.users': 3,
    'identity.sessions': 3,
    'identity.login_attempts': 1,
    // The organization, 4 invites, 3 of them accepted, 3 reset links, and one of those used. The check of the roles
    // also renames the organization and changes a role, but to the same values, which leaves no entry.
    audit_events: 12,
  }
  // The audit log has the organization, and 2 invites that were both accepted.
  const inSecond = {
    organization_members: 2,
    invites: 2,
    'identity.users': 2,
    'identity.sessions': 2,
    audit_events: 5,
  }
  check(
    'each organization has exactly the expected rows',
    isDeepStrictEqual(await countRows(first), onlyRows(expected)) &&
      isDeepStrictEqual(await countRows(second), onlyRows(inSecond)),
  )

  checkForLeaks(secrets, await readLogs(startedAt))
  const { stdout: dump } = await compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'opspilot', '-d', 'opspilot'])
  // Emails are stored as they are, everything else only as a hash.
  const hashed = new Map([...secrets].filter(([name]) => !name.startsWith('an email')))
  check('the search finds the emails in the database', emails.every((email) => dump.includes(email)))
  checkForLeaks(hashed, { 'the database': dump })
}

await run(main, { limitMs: 90_000 })
