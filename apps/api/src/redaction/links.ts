import { redactCardNumbers } from './card-numbers.js'

// For text that people write. In telemetry, urls.ts removes far more of a link.

/** A character as it is, or encoded once or several times, as in a link inside a link. */
const encoded = (plain: string, code: string) => `(?:${plain}|%(?:25)*${code})`
const COLON = encoded(':', '3a')
// Some JSON writers escape "/" as "\/".
const SLASH = encoded(String.raw`\\*\/`, '2f')
const AT = encoded('@', '40')

const SCHEME_END = `${COLON}${SLASH}${SLASH}`
// The next URL ends this one, because the query stays and can hold a URL with a password.
const LINK = new RegExp(String.raw`(${SCHEME_END})((?:(?!${SCHEME_END})[^\s"])+)`, 'gi')
const HOST_END = new RegExp(String.raw`(?<!\\)\\*\/|[?#]|%(?:25)*(?:2f|3f|23)`, 'i')
const LAST_AT = new RegExp(`^.*${AT}`, 'is')
// "user:pa/ss@host": what looks like a port is the start of a password that contains a slash.
const PASSWORD_START = new RegExp(String.raw`${COLON}\d{0,5}[^\d\s)\]}>'\x60,;.:%]`, 'i')
const PORT = new RegExp(String.raw`${COLON}\d+$`, 'i')
const CREDENTIALS = '[redacted:credentials]'

const SEPARATOR = String.raw`(?:[?&#;]|%(?:25)*(?:3f|26|23|3b)|\\u0026)`
// What it may be called for `redactNamedSecrets` is decided there.
const SECRET_NAME =
  /^(?:sig|sign|signature|hmac|code|key|auth|ticket|sid|session|pw|[\w.-]*(?:[-_]signature|[-_]code|[-_]verifier|-credential|-security-token))$/i
const HARMLESS_CODE =
  /(?:^|[-_.])(?:status|error|err|exit|return|response|result|reason|http|country|currency|lang|language|locale|region|area|state|zip|postal|post|product|item|color|type|event)[-_]code$/i
// Everything up to the next parameter, the end of the string that holds the link, or a space.
const VALUE = /(?:[^\s"'`&#\\]|\\+(?!["'`\\]|u0026|u0023)|['`](?=\w))+/iy
const PARAMETER = new RegExp(String.raw`${SEPARATOR}((?:[\w.[\]-]|%5b|%5d)+)(?:=|%(?:25)*3d)["'\x60]?`, 'gi')
const SENTENCE_END = '.,;:!?)>'

// The address of a webhook is a secret, also when its parts are plain numbers or IDs.
const WEBHOOK = new RegExp(
  '((?:' +
    [
      ['hooks\\.slack\\.com', '(?:services|workflows|triggers)'],
      ['webhook\\.office\\.com', 'webhookb2'],
      ['discord(?:app)?\\.com', `api${SLASH}(?:v\\d{1,3}${SLASH})?webhooks`],
      ['hooks\\.zapier\\.com', `hooks${SLASH}catch`],
    ]
      .map(([host, path]) => `${host}${SLASH}${path}`)
      .join('|') +
    String.raw`)${SLASH})((?:[^\s"'<\\\x60]|\\+\/)+)`,
  'gi',
)
const CARD = /\d(?:(?:[ +-]|%(?:25)*(?:20|2b|2d))?\d){13,}/gi

/** Drops credentials, and the values of parameters whose name says that they are secret. The rest of a link stays. */
export function redactLinks(text: string): string {
  const withoutAddresses = text
    .replace(LINK, (_, scheme: string, rest: string) => scheme + removeCredentials(rest, scheme.includes('%')))
    .replace(WEBHOOK, (_, address: string, secret: string) => `${address}[redacted:token]${sentenceEnd(secret)}`)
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

/** `link` is without its scheme. One inside another link ends at the next parameter. */
function removeCredentials(link: string, isInside: boolean): string {
  const end = isInside ? link.search(/[&']/) : -1
  const url = end < 0 ? link : link.slice(0, end)
  const others = link.slice(url.length)
  const hostEnd = url.search(HOST_END)
  const authority = hostEnd < 0 ? url : url.slice(0, hostEnd)
  // With a parameter in it, as in "host?to=ada@b.example", it may be no user. Then a label replaces it, or the link
  // would seem to lead somewhere else.
  const withoutUser = (removed: string) =>
    (/[?&][\w.-]+=/.test(removed) ? `${CREDENTIALS}@` : '') + url.slice(removed.length) + others
  const user = LAST_AT.exec(authority)?.[0]
  if (user !== undefined) {
    if (user.startsWith(CREDENTIALS)) return link
    return withoutUser(user)
  }
  const password = LAST_AT.exec(url)?.[0]
  if (password === undefined || authority.startsWith('[')) return link
  if (PASSWORD_START.test(authority)) return withoutUser(password)
  // "user:12?ss@host": a password can also start like a port, but this may be a real one.
  if (PORT.test(authority) && /^(?:[?#]|%(?:25)*(?:3f|23))/i.test(url.slice(authority.length))) {
    return `${CREDENTIALS}@${url.slice(password.length)}${others}`
  }
  return link
}

/** Judged by the last part, as in "user[code]". */
function isSecret(name: string): boolean {
  const last = name.split(/[[\]]|%5b|%5d/i).filter(Boolean).at(-1) ?? ''
  return SECRET_NAME.test(last) && !HARMLESS_CODE.test(last)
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
const RUN = /[A-Za-z0-9]{16,}/g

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
  return /\d/.test(run) && /[g-z]/i.test(run) && !HARMLESS_RUN.test(run)
}
