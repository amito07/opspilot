import { redactCardNumbers } from './card-numbers.js'
import { removeInvisible } from './invisible.js'
import { redactLinks, redactLinkTokens } from './links.js'
import { redactAuthorization, redactNamedSecrets } from './named-secrets.js'
import { redactSqlValues } from './sql-values.js'
import { redactSql } from './sql.js'
import { redactConnectionStrings, redactUrls } from './urls.js'

/**
 * Removes secrets and personal data from text. When unsure, it removes too much.
 *
 * The text is hostile, so every pattern must run in linear time. Two rules make sure of that:
 * - Neighbouring repeated parts never match the same character, so there is only one way to divide a text.
 * - A part of unlimited length stops where the next match can start, or belongs to the match even when no
 *   secret follows. Otherwise the same text would be read again for every match.
 */
export function scrub(text: string): string {
  return repeat(STEPS, text)
}

/**
 * Like `scrub`, but for text that people write, such as comments. They cannot be edited, so a link or the words after
 * a query must not disappear. Links lose only credentials and what looks like a secret, and SQL its quoted values.
 */
export function scrubWritten(text: string): string {
  return repeat(WRITTEN_STEPS, text)
}

function repeat(steps: ((text: string) => string)[], text: string): string {
  let result = text
  // A replacement can join what was separate, such as the groups of a card number inside a URL. Repeating
  // until nothing changes removes that too, and makes scrubbing twice the same as scrubbing once.
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = result
    for (const step of steps) result = step(result)
    if (result === before) return result
  }
  return '[redacted:unstable]'
}

// Two are usual: one that changes the text, and one that finds nothing more. Only a text built to hide
// something needs more than this, so none of it is kept.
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

const WRITTEN_STEPS = [
  removeInvisible,
  redactPrivateKeys,
  redactConnectionStrings,
  redactLinks,
  redactAuthorization,
  redactNamedSecrets,
  redactJwts,
  redactKnownTokens,
  // Not with the links above, or it would cut a JWT or a known token into pieces and leave some of them.
  redactLinkTokens,
  redactWrittenEmails,
  redactCardNumbers,
  redactSqlValues,
]

// A key that was cut off has no END line. Then everything after BEGIN goes.
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[^]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g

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
    '(?:AKIA|ASIA)[A-Z0-9]{16,}', // AWS
    '(?:gh[pousr]_|github_pat_)\\w{8,}',
    'glpat-[\\w-]{8,}', // GitLab
    '(?:[srp]k_(?:live|test)|whsec)_\\w{8,}', // Stripe
    '(?:xox[a-z]|xapp)-[\\w-]{8,}', // Slack
    'AIza[\\w-]{20,}', // Google
    'ya29\\.[\\w-]{8,}', // Google OAuth
    'npm_\\w{20,}',
    'SG\\.[\\w-]{22}\\.[\\w-]{43}', // SendGrid
    'shp(?:at|ss|ca|pa)_[0-9a-fA-F]{32}', // Shopify
    'hf_[A-Za-z0-9]{30,}', // Hugging Face
    'do[por]_v1_[0-9a-f]{64}', // DigitalOcean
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

// The ID of a chat in a link to a Teams message. "tacv2" and "v2" are cut before the digit.
const TEAMS_CHAT = /(?:@|%40|\\u0040)thread\.(?:tacv|skype)$/i

function redactWrittenEmails(text: string): string {
  return text.replace(EMAIL, (email) => (TEAMS_CHAT.test(email) ? email : '[redacted:email]'))
}
