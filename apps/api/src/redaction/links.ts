import { redactCardNumbers } from './card-numbers.js'
import { startsPassword } from './urls.js'

// For text that people write. In telemetry, urls.ts removes far more of a link.

/** A character as it is, or encoded once or several times, as in a link inside a link. */
const encoded = (plain: string, code: string) => `(?:${plain}|%(?:25)*${code})`
const COLON = encoded(':', '3a')
// Some JSON writers escape "/" as "\/".
const SLASH = encoded(String.raw`\\*\/`, '2f')
const AT = encoded('@', '40')

const SCHEME_END = `${COLON}${SLASH}${SLASH}`
// The next link ends this one.
const REST = new RegExp(String.raw`(?:(?!${SCHEME_END})[^\s"])*`, 'iy')
const REST_OF_ENCODED = new RegExp(String.raw`(?:(?!${SCHEME_END})[^\s"&])*`, 'iy')
const LAST_AT = new RegExp(`^.*${AT}`, 'i')
const CREDENTIALS = '[redacted:credentials]@'

// A link that was encoded once ends its host at "/" or "%2F". But "%252F" was "%2F" before, a part of the password.
// So each level has its own patterns. From the last one on, any level counts.
const LEVELS = [0, 1, 2, 3, 4].map((level, _, { length }) => {
  const atLevel = (codes: string) =>
    level === 0 ? '(?!)' : `%(?:25)${level === length - 1 ? '*' : `{0,${level - 1}}`}(?:${codes})`
  return {
    // User, password, host and port. A space or quote cannot stand in them, and a plain "&" ends what is encoded.
    authority: new RegExp(String.raw`(?:(?!${atLevel('2f|3f|23|20|22|0a|0d')})[^\s"/?#\\${level ? '&' : ''}])*`, 'iy'),
    lastAt: new RegExp(`^.*(?:@|${atLevel('40')})`, 'i'),
    colon: new RegExp(atLevel('3a'), 'gi'),
    query: new RegExp(`[?#]|${atLevel('3f|23')}`, 'iy'),
  }
})

const SEPARATOR = String.raw`(?:[?&#;]|%(?:25)*(?:3f|26|23|3b)|\\u0026)`
// What it may be called for `redactNamedSecrets` is decided there. The last word of a name counts, as in "authCode".
const SECRET_NAME = /^(?:sig|sign|key|auth|ticket|session|pw|.*-(?:credential|security-token))$/i
const SECRET_WORD = /^(?:signature|code|verifier|sid|hmac)$/i
const BEFORE_HARMLESS_CODE =
  /^(?:status|error|err|exit|return|response|result|reason|http|country|currency|lang|language|locale|region|area|state|zip|postal|post|product|item|color|type|event|key)$/i
// Everything up to the next parameter, the end of the string that holds the link, or a space.
const VALUE = /(?:[^\s"'`&#\\]|\\+(?!["'`\\]|u0026|u0023)|['`](?=\w))+/iy
const PARAMETER = new RegExp(String.raw`${SEPARATOR}((?:[\w.[\]-]|%5b|%5d)+)(?:=|%(?:25)*3d)["'\x60]?`, 'gi')
const SENTENCE_END = '.,;:!?)>'

// The address of a webhook is a secret, also when its parts are plain numbers or IDs.
const WEBHOOK = new RegExp(
  '((?:' +
    [
      ['hooks\\.slack(?:-gov)?\\.com', '(?:services|workflows|triggers)'],
      ['(?:webhook|outlook)\\.office\\.com', 'webhook(?:b2)?'],
      ['discord(?:app)?\\.com', `api${SLASH}(?:v\\d{1,3}${SLASH})?webhooks`],
      ['hooks\\.zapier\\.com', `hooks${SLASH}(?:catch|standard)`],
    ]
      .map(([host, path]) => `${host}${SLASH}${path}`)
      .join('|') +
    String.raw`)${SLASH})((?:[^\s"'<\\\x60]|\\+\/)+)`,
  'gi',
)
const CARD = /\d(?:(?:[ +-]|%(?:25)*(?:20|2b|2d))?\d){13,}/gi

/** Drops credentials, and the values of parameters whose name says that they are secret. The rest of a link stays. */
export function redactLinks(text: string): string {
  const withoutAddresses = removeCredentials(text).replace(
    WEBHOOK,
    (_, address: string, secret: string) => `${address}[redacted:token]${sentenceEnd(secret)}`,
  )
  return redactParameters(withoutAddresses).replace(CARD, redactCard)
}

function redactParameters(text: string): string {
  let result = ''
  let copiedTo = 0
  PARAMETER.lastIndex = 0
  for (let match = PARAMETER.exec(text); match; match = PARAMETER.exec(text)) {
    // The value of any other parameter is searched too, because a ";" in it can start the next one.
    const start = (VALUE.lastIndex = PARAMETER.lastIndex)
    if (!isSecret(match[1] ?? '')) continue
    const value = VALUE.exec(text)?.[0]
    if (value === undefined) continue
    result += `${text.slice(copiedTo, start)}[redacted:secret]${sentenceEnd(value)}`
    copiedTo = PARAMETER.lastIndex = start + value.length
  }
  return result + text.slice(copiedTo)
}

function removeCredentials(text: string): string {
  let result = ''
  let copiedTo = 0
  const schemes = new RegExp(SCHEME_END, 'gi')
  for (let match = schemes.exec(text); match; match = schemes.exec(text)) {
    const start = schemes.lastIndex
    const [size, isCertain] = findCredentials(text, start, match[0])
    if (size === 0 || text.slice(start, start + size) === CREDENTIALS) continue
    // If this is no password, the link would seem to lead somewhere else. The label prevents that.
    result += text.slice(copiedTo, start) + (isCertain ? '' : CREDENTIALS)
    copiedTo = schemes.lastIndex = start + size
  }
  return result + text.slice(copiedTo)
}

/** How long the user and password at `start` are with their "@", and whether they are certain to be that. */
function findCredentials(text: string, start: number, scheme: string): [size: number, isCertain: boolean] {
  // "%3A" is one level of encoding, "%253A" two.
  const level = Math.max(0, ...(scheme.match(/%(?:25)*/g) ?? []).map((encoding) => (encoding.length + 1) / 2))
  const { authority: pattern, lastAt, colon, query } = LEVELS[Math.min(level, LEVELS.length - 1)] ?? LEVELS[0]!
  const authority = matchAt(pattern, text, start)
  const user = lastAt.exec(authority)?.[0]
  // In "host&to=ada@b.example" it may be no user.
  if (user !== undefined) return [user.length, !/&[\w.-]+=/.test(user)]

  const plain = authority.replace(colon, ':')
  const end = start + authority.length
  // "user:12?ss@host": a password can also start like a port, but this may be a real one.
  const mayBePassword = startsPassword(plain) || (/:\d+$/.test(plain) && matchAt(query, text, end) !== '')
  const rest = mayBePassword ? matchAt(level === 0 ? REST : REST_OF_ENCODED, text, end) : ''
  // Without a rest this finds "https://bob%3Ahunter2%40host", which is encoded in the wrong place.
  return [LAST_AT.exec(authority + rest)?.[0].length ?? 0, false]
}

function matchAt(sticky: RegExp, text: string, index: number): string {
  sticky.lastIndex = index
  return sticky.exec(text)?.[0] ?? ''
}

/** Judged by the last part, as in "user[code]". */
function isSecret(name: string): boolean {
  const last = name.split(/[[\]]|%5b|%5d/i).filter(Boolean).at(-1) ?? ''
  const words = last.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
  const isHarmless = /^code$/i.test(words.at(-1) ?? '') && BEFORE_HARMLESS_CODE.test(words.at(-2) ?? '')
  return SECRET_NAME.test(last) || (SECRET_WORD.test(words.at(-1) ?? '') && !isHarmless)
}

/** What stands after the link and not in it, such as the ")." at the end of a sentence. */
function sentenceEnd(value: string): string {
  let start = value.length
  while (start > 0 && SENTENCE_END.includes(value[start - 1] ?? '')) start--
  return value.slice(start)
}

/** `redactCardNumbers` knows only plain spaces and dashes between the digits. */
function redactCard(run: string): string {
  if (!/[+%]/.test(run)) return run
  const plain = run.replace(/\+|%(?:25)*(?:20|2b|2d)/gi, ' ')
  const redacted = redactCardNumbers(plain)
  return redacted === plain ? run : redacted.replaceAll(' ', '+')
}

const HOST = /:\\*\/\\*\/[^\s/?#\\]*/
const AFTER_HOST = /[/?#]|%2f|%3f|%23/i
// An encoded character is matched on its own. Otherwise "%2Felasticsearch" would be a run with a digit.
const RUN = /%(?:25)*[0-9a-f]{2}|[a-z0-9]{16,}/gi

/**
 * Removes what looks like a token from the path, query and fragment of a link, with or without a host. A number, a
 * git hash and the parts of a UUID have no letter after "f", and the parts of a slug are short.
 */
export function redactLinkTokens(text: string): string {
  return text.replace(/[^\s"]+/g, (word) => {
    const first = word.search(AFTER_HOST)
    if (first < 0) return word
    const host = HOST.exec(word)
    // A path can also stand before the first host.
    const hostEnd = host ? host.index + host[0].length : 0
    const start = host && first > host.index ? hostEnd : first
    return word.slice(0, start) + word.slice(start).replace(RUN, (run) => (isToken(run) ? '[redacted:token]' : run))
  })
}

// The ID of a Slack message, and a time such as 20261230T104200Z.
const HARMLESS_RUN = /^(?:[A-Za-z]\d+|\d{8}T\d{6}Z?)$/

function isToken(run: string): boolean {
  return !run.startsWith('%') && /\d/.test(run) && /[g-z]/i.test(run) && !HARMLESS_RUN.test(run)
}
