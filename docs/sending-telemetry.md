# Sending telemetry

How to send logs, metrics and deployments from your application to OpsPilot.

**Filter at the source.** OpsPilot scrubs secrets and personal data before it stores anything, but scrubbing cannot catch everything. Your application must not log secrets in the first place. See [what gets through](#what-scrubbing-misses).

## Create a credential

Whoever runs OpsPilot does this, in the OpsPilot folder, with the stack running (`pnpm stack:up`).

Create the organization. This prints its ID:

```bash
pnpm operator create-organization --name "Acme"
```

Create a credential for one service in one environment:

```bash
pnpm operator create-credential --organization <organization ID> --service payment-service --environment production --capabilities "logs,metrics,deployments" --expires-in-days 90
```

- This prints the credential once. It cannot be shown again, so put it straight into your secret store.
- The service and the environment are created if they do not exist. Their names have 1 to 63 lowercase letters, digits and dashes, and start with a letter or digit.
- `--capabilities` is one or more of `logs`, `metrics` and `deployments`. Keep the quotes: without them, PowerShell splits the list and the command fails.
- `--expires-in-days` is 1 to 99999. Without it, the credential never expires.

## Test the connection

With the credential in a variable, as [below](#send-logs), ask what it is for. This stores no telemetry and works even when the credential has reached its limit:

```bash
curl -X POST http://127.0.0.1:3001/v1/integrations/test -H "Authorization: Bearer $OPSPILOT_CREDENTIAL"
```

The answer names the service, the environment and the `capabilities`. A credential that does not work gets `401`.

## Revoke or rotate a credential

In the browser, an admin opens the service and uses **Revoke** and **New credential**. The page also shows when each environment last sent something, and why records were rejected.

There is no operator command for it. With the API, first [sign in](../README.md#accept-an-invite-and-sign-in) as an admin, which puts the session in `cookies.txt`, and set the two variables:

```bash
API=http://127.0.0.1:3001/v1
ORIGIN=http://localhost:3000
```

List the services, then the credentials of one of them. The part of a credential between `opk_` and the next `_` is its `keyId`, which tells you which entry is which. `lastUsedAt` is the last time it sent something or tested the connection, or `null`:

```bash
curl -b cookies.txt "$API/services"
curl -b cookies.txt "$API/services/<service ID>/credentials"
```

Revoke one by its `id`. It stops working at once, and cannot be turned on again:

```bash
curl -b cookies.txt -X POST -H "Origin: $ORIGIN" \
  "$API/credentials/<credential ID>/revoke"
```

**To rotate a credential** without losing data, create the new one first. Both work at the same time:

```bash
curl -b cookies.txt "$API/services/<service ID>/credentials" \
  -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "environmentId": "<environment ID>", "capabilities": ["logs", "metrics"], "expiresInDays": 90 }'
```

The answer holds the new credential as `key`, and it cannot be shown again. Give it to your application, check that records arrive, and then revoke the old one. Delete `cookies.txt` when you are done: whoever has it is signed in as you.

## Send logs

The API listens on this computer only for now: `127.0.0.1`, port 3001.

The examples are for Bash. On Windows, use Git Bash. Put the credential in a variable first:

```bash
read -rs OPSPILOT_CREDENTIAL   # paste the credential and press Enter
```

```bash
curl http://127.0.0.1:3001/v1/ingestion/logs \
  -H "Authorization: Bearer $OPSPILOT_CREDENTIAL" \
  -H "Content-Type: application/json" \
  --data @- <<JSON
{
  "records": [
    {
      "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
      "severity": "error",
      "message": "Connection pool exhausted",
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7",
      "attributes": { "http.route": "/pay", "http.response.status_code": 503 }
    }
  ]
}
JSON
```

| Field | Required | Value |
|---|---|---|
| `timestamp` | Yes | An RFC 3339 time with `Z` or an offset, such as `2026-12-29T10:15:30.123Z`. A fraction has at most 9 digits. Stored to the millisecond |
| `severity` | Yes | One of the names below, in any case |
| `message` | Yes | Text that is not empty |
| `traceId` | No | 32 hexadecimal characters |
| `spanId` | No | 16 hexadecimal characters |
| `attributes` | No | An object. See [attributes](#attributes) |
| `eventId` | No | Your own ID for the record, 1 to 200 characters. See [repeats](#repeats) |

| Severity sent | Stored as |
|---|---|
| `trace` | `TRACE` |
| `debug` | `DEBUG` |
| `info`, `notice` | `INFO` |
| `warn`, `warning` | `WARN` |
| `error`, `err` | `ERROR` |
| `fatal`, `critical`, `alert`, `emergency` | `FATAL` |

## Send metrics

```bash
curl http://127.0.0.1:3001/v1/ingestion/metrics \
  -H "Authorization: Bearer $OPSPILOT_CREDENTIAL" \
  -H "Content-Type: application/json" \
  --data @- <<JSON
{
  "records": [
    {
      "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
      "name": "http.server.duration",
      "type": "gauge",
      "value": 12.5,
      "unit": "ms",
      "attributes": { "http.route": "/pay" }
    }
  ]
}
JSON
```

| Field | Required | Value |
|---|---|---|
| `timestamp` | Yes | As for logs |
| `name` | Yes | 1 to 128 characters: letters, digits, `_`, `.`, `/` and `-`, starting with a letter |
| `type` | Yes | `gauge` for a current value, `delta` for the change since the last sample |
| `value` | Yes | A number, not text |
| `unit` | No | 1 to 32 characters: letters, digits and `% { } / . _ ^ * -` |
| `attributes`, `eventId` | No | As for logs |

A name, type, unit and the stored attributes together make one **series**. An environment of a service can send 1,000 different series on one UTC day. After that, records of a new series are rejected, and the known ones are still stored. So do not put values that always change, such as a request ID, into an attribute of a metric.

## Send deployments

```bash
curl http://127.0.0.1:3001/v1/ingestion/deployments \
  -H "Authorization: Bearer $OPSPILOT_CREDENTIAL" \
  -H "Content-Type: application/json" \
  --data @- <<JSON
{
  "records": [
    {
      "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
      "version": "v2.3.1",
      "status": "succeeded",
      "description": "Larger connection pool"
    }
  ]
}
JSON
```

| Field | Required | Value |
|---|---|---|
| `timestamp` | Yes | As for logs |
| `version` | Yes | 1 to 200 characters, such as a release or a commit |
| `status` | No | `started`, `succeeded`, `failed` or `rolled_back`. Without it, `succeeded` |
| `description` | No | Up to 1,000 characters. Scrubbed like a log message |
| `eventId` | No | As for logs |

Deployments have no attributes. An investigation reads those in the incident's window and in the time before it: as long as the window, but at least an hour.

## The answer

`202` means that the request was handled, not that every record was stored. Always check `rejected`:

```json
{ "accepted": 2, "duplicates": 0, "rejected": [{ "index": 1, "reason": "invalid_severity" }] }
```

`index` is the position in `records`, starting at 0. The good records of the batch are stored, even when others are rejected.

### Repeats

A record that was stored before is not stored again. It counts under `duplicates`, so you can safely send a whole batch again.

- With an `eventId`, two records are the same if the ID and the timestamp are. Nothing else is compared, and the first one stays.
- Without one, they are the same if everything that is stored is the same. Two records that differ only in a dropped attribute, or only in a secret that was scrubbed, count as one.
- If your application can produce two equal records in the same millisecond and you need both, give each its own `eventId`.

OpsPilot keeps only a hash of the `eventId`.

### When to send again

| Answer | What to do |
|---|---|
| `202` | Nothing. Rejected records would be rejected again |
| `429` | Wait the number of seconds in `Retry-After`, then send the same batch |
| A timeout, no connection, or `500` and above | Send the same batch again after a pause. Make the pause longer each time, up to a minute |
| Any other `4xx` | Do not repeat it. Correct the request or the credential first |

Your application must not suffer when OpsPilot is slow or away. Send in the background with a short timeout, keep a limited number of records waiting, and drop the oldest when there are too many.

## Service and environment

The credential decides the organization, service and environment, so you do not need to send them.

- Leave out `serviceId`. The credential already decides it, and a wrong one refuses the whole request.
- You can send `environment`, next to `records` or inside a record. It must be exactly the name given to `create-credential`.
- Never send `organizationId`.

## Limits

| Limit | Value |
|---|---|
| Records in a request | 500 |
| Records per minute for one credential | 6,000, unless whoever runs OpsPilot changed it |
| Metric series per environment on one UTC day | 1,000 |
| Request body, after decompression | 1 MB (1,048,576 bytes) |
| One record, as JSON without extra spaces | 16 KB (16,384 bytes) |
| Attributes in a record, including those that get dropped | 50 |
| Age of a record | 24 hours |
| Time ahead of the server's clock | 5 minutes |

The limit per minute counts every record you send, also rejected and repeated ones. A batch that would go over it gets `429` as a whole and is not counted.

**Telemetry is removed after 14 days**, unless whoever runs OpsPilot changed that. Incidents, reports and the evidence in them stay.

## Why a record is rejected

A record with several problems gets one reason.

| Reason | Cause |
|---|---|
| `invalid_record` | The record is not an object |
| `record_too_large` | It is over 16 KB, or nested extremely deeply |
| `invalid_event_id` | The `eventId` is not text of 1 to 200 characters |
| `unknown_field` | It has a field that is not listed above. `serviceId` and `environment` do not count as unknown |
| `invalid_timestamp` | The timestamp is missing or not in the right format |
| `timestamp_too_old` | It is more than 24 hours old |
| `timestamp_in_future` | It is more than 5 minutes ahead |
| `invalid_attributes` | `attributes` is not an object |
| `too_many_attributes` | It has more than 50 attributes |
| `invalid_severity` | The severity is missing or unknown |
| `invalid_message` | The message is missing, not text, or empty |
| `invalid_trace_id`, `invalid_span_id` | The ID has the wrong form, or contains what looks like a payment card number |
| `invalid_name`, `invalid_unit` | The name or unit has the wrong form, or contains what looks like a secret |
| `unsupported_metric_type` | The type is not `gauge` or `delta` |
| `invalid_value` | The value is not a number, or is too large for one |
| `too_many_series` | The metric would be a new series over the limit for today |
| `invalid_version` | The version is missing, has the wrong form, or contains what looks like a secret |
| `invalid_status` | The status is not one of the four |
| `invalid_description` | The description is not text, or is over 1,000 characters |

OpsPilot counts the rejected records of each environment by reason. It keeps nothing of what was in them.

## Errors

For any other status than `202`, nothing was stored, except possibly after a `500`. The body looks like this:

```json
{ "error": { "code": "invalid_credential", "message": "A valid ingestion credential is required" } }
```

| Status | Code | Cause |
|---|---|---|
| 400 | `invalid_body` | The body is not JSON, has no filled `records` list, or has an unknown field next to it. Also when `Content-Type` is not `application/json` |
| 400 | `too_many_records` | More than 500 records |
| 400 | `organization_not_allowed` | The request contains `organizationId` |
| 401 | `invalid_credential` | The credential is missing, wrong, expired or revoked. The answer does not say which |
| 403 | `missing_capability` | The credential is not for this kind of data |
| 403 | `scope_mismatch` | `serviceId` or `environment` does not match the credential |
| 404 | `not_found` | The address is wrong |
| 413 | `body_too_large` | The body is over 1 MB |
| 415 | `unsupported_media_type` | The character set or compression is not supported |
| 429 | `quota_exceeded` | The credential has reached its limit of records per minute. `Retry-After` says how many seconds to wait |
| 500 | `internal_error` | Something failed in OpsPilot |

## Attributes

These attributes are stored:

| Group | Names |
|---|---|
| HTTP | `http.request.method`, `http.response.status_code`, `http.route`, `url.path`, `server.address`, `server.port` |
| Errors | `error.type`, `exception.type`, `exception.message` |
| Database | `db.system.name`, `db.operation.name`, `db.client.connection.pool.name`, `db.client.connection.state` |
| Messaging | `messaging.system`, `messaging.destination.name`, `messaging.operation.name` |
| Calls | `rpc.system`, `rpc.service`, `rpc.method`, `peer.service` |
| Origin | `service.version`, `service.instance.id`, `host.name`, `k8s.pod.name`, `k8s.namespace.name`, `cloud.region`, `logger.name`, `thread.name`, `requestId` |

Values must be text, a number, `true` or `false`. An admin can add up to 20 names for a service. Sign in as [above](#revoke-or-rotate-a-credential), then send the whole list, which replaces the earlier one. It applies to the next batch:

```bash
curl -b cookies.txt -X PUT "$API/services/<service ID>/attributes" \
  -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data '{ "attributes": ["tenant.plan", "cart.size"] }'
```

A name has up to 64 letters, digits, `.`, `_` and `-`, and starts with a letter. Names that suggest credentials, SQL, headers or bodies are never allowed. The check is broad, so it also refuses some harmless ones, such as `token.count`. Values of added attributes are scrubbed too.

**Dropped attributes are not reported**: any other name or kind of value is left out without a word, and so is a number that looks like a payment card number. The record still counts as accepted.

## What scrubbing removes

Messages and text attributes are scrubbed. A secret is replaced by a label, such as `[redacted:secret]`. When unsure, OpsPilot removes too much.

- Values with a telling name, such as `password=`, `"api_key":` or `client_secret:`
- `Authorization` and `Cookie` headers, `Bearer` tokens and JWTs
- Well-known kinds of token, such as those of AWS, GitHub, Stripe, Slack and Google, and OpsPilot credentials
- Private keys
- Credentials in connection strings and URLs
- Everything after `?` or `#` in a URL. IDs in its path become `{id}`
- Email addresses and payment card numbers
- These SQL statements: `SELECT ... FROM`, `INSERT INTO`, `REPLACE INTO`, `UPDATE ... SET`, `DELETE FROM` and `MERGE INTO ... USING (`. **All text after the start of the statement in the same message is removed too**, so put what you need before it, or in another record

## What scrubbing misses

These are known to be stored as they are:

- Passwords and tokens written in prose: `the password is x`, `token x is invalid`
- The later words of a password with spaces and no quotes. In `password: correct horse battery`, only `correct` is removed
- A value on the line after its name
- A name and its value in separate fields: `{"name":"password","value":"x"}` or `<add key="Password" value="x"/>`
- Values with a very short name, such as `key=` or `pw=`
- `session=`, `sid=`, `auth=` and `signature=`, except in a `Cookie` header or after the `?` of a URL
- Short tokens in the path of a URL: `/reset/x7Kp2`
- What follows `#` in a link that does not start with `/`, `http://` or `https://`: `docs/page#x`
- `curl -u user:password`
- The lines of a private key when they are logged without its BEGIN line, for example one line per record
- The values in other SQL, such as `CALL`, `EXEC`, `CREATE USER ... IDENTIFIED BY`, `ALTER`, `SET`, `GRANT`, and `MERGE` with a table name after `USING`
- SQL parameters logged apart from their statement: `parameters: $1 = 'x'`
- SQL written in an unusual way, such as `select id alias from users`, or with spaces around a dot
- Personal data other than email addresses and card numbers, such as names, phone numbers, postal addresses and IP addresses

There will be others. If a secret got through, change it: treat it as leaked.

`pnpm smoke:ingest` sends fresh secrets of many kinds to the running stack and checks that none of them reached the database or the logs.
