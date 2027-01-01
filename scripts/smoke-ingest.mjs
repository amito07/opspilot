// Proves on the running stack that a batch lands under the right organization, that a repeated one is stored once, that
// a credential has a limit, and that secrets are nowhere in the database or the logs. Start the stack first with `pnpm stack:up`.
// Prints no secret, and removes what it stored.
import { randomBytes, randomInt } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  check,
  checkForLeaks,
  compose,
  countRows,
  createOrganization,
  KEY,
  onlyRows,
  operator,
  readClock,
  readLogs,
  request,
  run,
  send,
  sql,
} from './stack.mjs'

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
const deploymentMarker = `${marker}-deployment`
// Enough batches to use up the default limit, even if a new minute starts halfway.
const MAX_BATCHES = 26

function logBatch() {
  const log = { timestamp: new Date().toISOString(), severity: 'error' }
  const records = messages.map((message) => ({ ...log, message: `${message.marker} ${message.text}` }))
  records[0].attributes = {
    'exception.message': `password=${secret('a password in an attribute')}`,
    'user.note': secret('an attribute that is not on the list'),
  }
  records[1].eventId = secret('an event ID')
  records.push({ ...log, message: 'refused', spanId: secret('a card number as a span ID', cardNumber()) })
  records.push({ ...log, message: 'refused', [secret('the name of an unknown field')]: 1 })
  const rejected = [
    { index: messages.length, reason: 'invalid_span_id' },
    { index: messages.length + 1, reason: 'unknown_field' },
  ]
  return { body: JSON.stringify({ records }), rejected }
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

function deploymentBatch() {
  const description = `${deploymentMarker} password=${secret('a password in a deployment')}`
  return JSON.stringify({ records: [{ timestamp: new Date().toISOString(), version: 'v1.2.3', description }] })
}

/** Sends the same batch until the credential has reached its limit. */
async function useUpLimit(key) {
  const record = { timestamp: new Date().toISOString(), severity: 'info', message: `${marker}-fill` }
  const body = JSON.stringify({ records: Array.from({ length: 500 }, () => record) })
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const answer = await send('logs', key, body)
    if (answer.status !== 202) return answer
  }
}

async function main(toRemove) {
  const startedAt = await readClock()

  const sender = await createOrganization('Ingestion smoke test', toRemove)
  const bystander = await createOrganization('Ingestion smoke test, unused', toRemove)
  const scope = ['--organization', sender, '--service', 'smoke-service', '--environment', 'smoke']
  const key = await operator(['create-credential', ...scope, '--capabilities', 'logs,metrics,deployments'], KEY)
  const keySecret = secret('the credential', KEY.exec(key)[1])
  // How the dump would show it if it were stored as bytes.
  secret('the credential as bytes', Buffer.from(keySecret, 'base64url').toString('hex'))

  const connect = () =>
    request('integrations/test', { method: 'POST', headers: { Authorization: `Bearer ${key}` } })
  const connected = await connect()
  check(
    'the connection test names the service and environment',
    connected.status === 200 &&
      connected.json?.service?.name === 'smoke-service' &&
      connected.json?.environment?.name === 'smoke',
  )

  const logs = logBatch()
  const logsAnswer = await send('logs', key, logs.body)
  const logsStored = { accepted: messages.length, duplicates: 0, rejected: logs.rejected }
  check('the log batch is accepted', logsAnswer.status === 202 && isDeepStrictEqual(logsAnswer.json, logsStored))

  const againAnswer = await send('logs', key, logs.body)
  const againStored = { accepted: 0, duplicates: messages.length, rejected: logs.rejected }
  check('sent again, it is not stored again', againAnswer.status === 202 && isDeepStrictEqual(againAnswer.json, againStored))

  const deployedAnswer = await send('deployments', key, deploymentBatch())
  const deployed = { accepted: 1, duplicates: 0, rejected: [] }
  check('the deployment is accepted', deployedAnswer.status === 202 && isDeepStrictEqual(deployedAnswer.json, deployed))

  const metrics = metricBatch()
  const metricsAnswer = await send('metrics', key, metrics.body)
  const metricsStored = { accepted: 1, duplicates: 0, rejected: metrics.rejected }
  check(
    'the metric batch is accepted',
    metricsAnswer.status === 202 && isDeepStrictEqual(metricsAnswer.json, metricsStored),
  )

  // Short, so that a parser that repeats its input would repeat all of it.
  const brokenAnswer = await send('logs', key, `{"a":${secret('a malformed body')}}`)
  check('a malformed body is refused', brokenAnswer.status === 400 && brokenAnswer.json?.error?.code === 'invalid_body')

  const one = { integration_credentials: 1, service_environments: 1, services: 1, ingestion_usage: 1 }
  const telemetry = { application_logs: messages.length, metric_samples: 1, metric_series: 1, deployment_events: 1 }
  // The audit log has the organization, the service with its environment, and the credential.
  const expected = onlyRows({ ...one, ...telemetry, ingestion_rejections: 3, audit_events: 3 })
  check('the sending organization has exactly the expected rows', isDeepStrictEqual(await countRows(sender), expected))
  const counts = await sql(
    `select string_agg(source || ' ' || reason || ' ' || coalesce(field, '-') || ' ' || count, ', ' order by source, reason)
     from ingestion_rejections where organization_id = '${sender}'`,
  )
  check(
    'the rejected records are counted by reason',
    counts === 'logs invalid_span_id spanId 2, logs unknown_field - 2, metrics invalid_name name 1',
  )
  check('the other new organization has no rows', isDeepStrictEqual(await countRows(bystander), onlyRows()))
  const owners = await sql(
    `select distinct organization_id from application_logs where message like '%${marker}%'
     union select distinct organization_id from metric_samples where attributes::text like '%${marker}%'
     union select distinct organization_id from deployment_events where description like '%${marker}%'`,
  )
  check('the batches are stored under the sending organization only', owners === sender)

  const { stdout: dump } = await compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'opspilot', '-d', 'opspilot'])
  const markers = [...messages.map((message) => message.marker), metricMarker, deploymentMarker]
  check('the search finds a harmless marker from every stored record', markers.every((text) => dump.includes(text)))

  const refused = await useUpLimit(key)
  check(
    'a credential that sends too much is told when to try again',
    refused?.status === 429 &&
      refused.json?.error?.code === 'quota_exceeded' &&
      /^([1-9]|[1-5]\d|60)$/.test(refused.headers.get('Retry-After')),
  )
  check('the connection test still works then', (await connect()).status === 200)

  const all = [connected, logsAnswer, againAnswer, deployedAnswer, metricsAnswer, brokenAnswer, refused]
  const answers = all.map((answer) => answer?.text).join()
  checkForLeaks(secrets, { 'the database': dump, 'the answers': answers, ...(await readLogs(startedAt)) })
}

await run(main, { limitMs: 60_000 })
