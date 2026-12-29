// Proves on the running stack that a batch lands under the right organization and that secrets in it are
// nowhere in the database or the logs. Start the stack first with `pnpm stack:up`.
// Prints no secret, and removes what it stored.
import { randomBytes, randomInt } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { check, compose, countRows, createOrganization, KEY, onlyRows, operator, run, send, sql } from './stack.mjs'

const LOGGING_SERVICES = ['api', 'ai-engine', 'postgres']

const secrets = new Map()
function secret(name, value = randomBytes(16).toString('hex')) {
  secrets.set(name, value)
  return value
}

/** A random number that passes the check for payment cards. */
function cardNumber() {
  const digits = `4${String(randomInt(1e14)).padStart(14, '0')}`
  const sum = [...digits].reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 2 : 1)
    return total + (value > 9 ? value - 9 : value)
  }, 0)
  return digits + String((10 - (sum % 10)) % 10)
}

const marker = `smoke-${randomBytes(4).toString('hex')}`
const messages = [
  `password=${secret('a password')}`,
  `{"api_key":"${secret('a JSON API key')}","status":503}`,
  `Authorization: Bearer ${secret('a Bearer header')}`,
  `postgresql://app:${secret('a connection string')}@db/orders`,
  `using ${'sk_' + 'live_'}${secret('a known token')} now`,
  `session eyJ${secret('a JWT')}.eyJzdWIi.c2ln expired`,
  `-----BEGIN ${'PRIVATE'} KEY-----\n${secret('a private key')}\n-----END ${'PRIVATE'} KEY-----`,
  `user ${secret('an email address')}@example.com not found`,
  `card ${secret('a card number', cardNumber())} declined`,
  `insert into users (nickname) values ('${secret('an SQL statement')}')`,
  `GET https://shop.example/reset?code=${secret('a URL query')}`,
].map((text, index) => ({ marker: `${marker}-${index}-log`, text }))
const metricMarker = `${marker}-metric`

function logBatch() {
  const log = { timestamp: new Date().toISOString(), severity: 'error' }
  const records = messages.map((message) => ({ ...log, message: `${message.marker} ${message.text}` }))
  records[0].attributes = {
    'exception.message': `password=${secret('a password in an attribute')}`,
    'user.note': secret('an attribute that is not on the list'),
  }
  records.push({ ...log, message: 'refused', spanId: secret('a card number as a span ID', cardNumber()) })
  return { body: JSON.stringify({ records }), rejected: [{ index: messages.length, reason: 'invalid_span_id' }] }
}

function metricBatch() {
  const metric = { timestamp: new Date().toISOString(), name: 'http.server.duration', type: 'gauge', value: 12.5 }
  const attributes = { 'service.version': metricMarker, 'error.type': `token=${secret('a token in a metric')}` }
  const refused = { ...metric, name: `${'sk_' + 'live_'}${secret('a token as a metric name')}` }
  return {
    body: JSON.stringify({ records: [{ ...metric, unit: 'ms', attributes }, refused] }),
    rejected: [{ index: 1, reason: 'invalid_name' }],
  }
}

async function main(toRemove) {
  // The containers' own clock, because the one on this computer can differ.
  const startedAt = await sql('select floor(extract(epoch from now()))')

  const sender = await createOrganization('Ingestion smoke test', toRemove)
  const bystander = await createOrganization('Ingestion smoke test, unused', toRemove)
  const scope = ['--organization', sender, '--service', 'smoke-service', '--environment', 'smoke']
  const key = await operator(['create-credential', ...scope, '--capabilities', 'logs,metrics'], KEY)
  const keySecret = secret('the credential', KEY.exec(key)[1])
  // How the dump would show it if it were stored as bytes.
  secret('the credential as bytes', Buffer.from(keySecret, 'base64url').toString('hex'))

  const logs = logBatch()
  const logsAnswer = await send('logs', key, logs.body)
  const logsStored = { accepted: messages.length, rejected: logs.rejected }
  check('the log batch is accepted', logsAnswer.status === 202 && isDeepStrictEqual(logsAnswer.json, logsStored))

  const metrics = metricBatch()
  const metricsAnswer = await send('metrics', key, metrics.body)
  const metricsStored = { accepted: 1, rejected: metrics.rejected }
  check(
    'the metric batch is accepted',
    metricsAnswer.status === 202 && isDeepStrictEqual(metricsAnswer.json, metricsStored),
  )

  // Short, so that a parser that repeats its input would repeat all of it.
  const brokenAnswer = await send('logs', key, `{"a":${secret('a malformed body')}}`)
  check('a malformed body is refused', brokenAnswer.status === 400 && brokenAnswer.json?.error?.code === 'invalid_body')

  const one = { integration_credentials: 1, service_environments: 1, services: 1 }
  const expected = onlyRows({ metric_samples: 1, application_logs: messages.length, ...one })
  check('the sending organization has exactly the expected rows', isDeepStrictEqual(await countRows(sender), expected))
  check('the other new organization has no rows', isDeepStrictEqual(await countRows(bystander), onlyRows()))
  const owners = await sql(
    `select distinct organization_id from application_logs where message like '%${marker}%'
     union select distinct organization_id from metric_samples where attributes::text like '%${marker}%'`,
  )
  check('the batches are stored under the sending organization only', owners === sender)

  const { stdout: dump } = await compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'opspilot', '-d', 'opspilot'])
  const markers = [...messages.map((message) => message.marker), metricMarker]
  check('the search finds a harmless marker from every stored record', markers.every((text) => dump.includes(text)))

  const places = { 'the database': dump, 'the answers': [logsAnswer, metricsAnswer, brokenAnswer].map((a) => a.text).join() }
  for (const service of LOGGING_SERVICES) {
    const { stdout, stderr } = await compose(['logs', '--no-color', '--since', startedAt, service])
    places[`the ${service} logs`] = stdout + stderr
    // Without this, a search that finds nothing could mean that nothing was read.
    const control = await compose(['logs', '--no-color', '--tail', '10', service])
    check(`the ${service} logs can be read`, (control.stdout + control.stderr).trim() !== '')
  }
  for (const [place, text] of Object.entries(places)) {
    const searched = text.toLowerCase()
    const leaked = [...secrets].filter(([, value]) => searched.includes(value.toLowerCase())).map(([name]) => name)
    check(`none of ${secrets.size} secrets is in ${place}${leaked.length ? `, found ${leaked.join(', ')}` : ''}`, !leaked.length)
  }
}

await run(main, { limitMs: 60_000 })
