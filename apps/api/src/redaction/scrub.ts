import { redactCardNumbers } from './card-numbers.js'
import { redactAuthorization, redactNamedSecrets } from './named-secrets.js'
import { redactSql } from './sql.js'
import { redactConnectionStrings, redactUrls } from './urls.js'

/**
 * Removes secrets and personal data from text. When unsure, it removes too much.
 *
 * The text is hostile, so every pattern must run in roughly linear time: a repeated part either has a
 * small upper limit, or can only start where the previous attempt ended.
 */
export function scrub(text: string): string {
  let result = text
  // A replacement can join what was separate, such as the groups of a card number inside a URL. Repeating
  // until nothing changes removes that too, and makes scrubbing twice the same as scrubbing once.
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = result
    for (const step of STEPS) result = step(result)
    if (result === before) break
  }
  return result
}

// Two are usual: one that changes the text, and one that finds nothing more.
const MAX_PASSES = 4

// The order matters. Later patterns would cut the earlier ones into pieces they no longer recognize.
const STEPS = [
  removeInvisible,
  redactPrivateKeys,
  redactConnectionStrings,
  redactUrls,
  redactAuthorization,
  redactNamedSecrets,
  redactJwts,
  redactKnownTokens,
  redactEmails,
  redactCardNumbers,
  redactSql,
]

// Terminal colors, as raw characters or as JSON escapes: "password\u001b[0m=x".
// eslint-disable-next-line no-control-regex
const COLOR = /(?:\u001b|\\u001b|\\x1b)\[[\d;]{0,20}[a-z]/gi
const INVISIBLE = /(?![\t\n])[\p{Cc}\p{Cf}]/gu

/** Also makes the text storable: Postgres refuses NUL and half of a surrogate pair. */
function removeInvisible(text: string): string {
  return text.toWellFormed().replace(COLOR, '').replace(INVISIBLE, '')
}

// A key that was cut off has no END line. Then everything after BEGIN goes.
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[^]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g

function redactPrivateKeys(text: string): string {
  return text.replace(PRIVATE_KEY, '[redacted:private-key]')
}

// "eyJ" is how base64 writes `{"`. The signature may be missing when the text was cut off.
const JWT = /eyJ[\w.+/=-]{10,}/g

function redactJwts(text: string): string {
  return text.replace(JWT, '[redacted:jwt]')
}

const KNOWN_TOKEN = new RegExp(
  [
    '(?:AKIA|ASIA)[A-Z0-9]{16}', // AWS
    '(?:gh[pousr]_|github_pat_)\\w{8,}',
    'glpat-[\\w-]{8,}', // GitLab
    '(?:[srp]k_(?:live|test)|whsec)_\\w{8,}', // Stripe
    '(?:xox[a-z]|xapp)-[\\w-]{8,}', // Slack
    'AIza[\\w-]{20,}', // Google
    'ya29\\.[\\w-]{8,}', // Google OAuth
    'npm_\\w{20,}',
    '(?<![A-Za-z0-9])sk-[\\w-]{20,}', // OpenAI, Anthropic
    'opk_[\\w-]{8,}', // OpsPilot, see credential-key.ts
  ].join('|'),
  'g',
)

function redactKnownTokens(text: string): string {
  return text.replace(KNOWN_TOKEN, '[redacted:token]')
}

const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+(?:@|%40|\\u0040)(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/giu

function redactEmails(text: string): string {
  return text.replace(EMAIL, '[redacted:email]')
}
