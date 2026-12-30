import { findPasswordEnd, SLASH } from './urls.js'

// For text that people write. In telemetry, urls.ts removes far more of a link.

// Unlike in urls.ts, the next URL ends this one, because the query stays and can hold a URL with a password.
const LINK = new RegExp(
  String.raw`((?:https?|wss?):${SLASH}${SLASH})([^\s"/?#\\]*)(?:(?!(?:https?|wss?):${SLASH}${SLASH})[^\s"])*`,
  'gi',
)
// The same in a parameter of another link: https%3A%2F%2Fuser%3Apassword%40host
const ENCODED_CREDENTIALS = /(%3a%2f%2f)(?:(?!%2f|%3f|%23)[^\s"'&?#/])*%40/gi

const SEPARATOR = String.raw`(?:&amp;|[?&#]|%3f|%26|%23|\\u0026)`
// What it may be called for `redactNamedSecrets` is decided there.
const SECRET_NAME = /^(?:sig|signature|code|key|auth|ticket|[\w.-]*(?:[-_]signature|-credential|-security-token))$/i
// Everything up to the next parameter, the end of the string that holds the link, or a space.
const VALUE = String.raw`(?:[^\s"'\x60&#\\]|\\+(?!["'\x60\\]|u0026|u0023)|['\x60](?=\w))+`
const PARAMETER = new RegExp(String.raw`(${SEPARATOR}([\w.-]+)(?:=|%3d)["'\x60]?)(${VALUE})`, 'gi')
const SENTENCE_END = '.,;:!?)>'

/** Drops credentials, and the values of parameters whose name says that they are secret. The rest of a link stays. */
export function redactLinks(text: string): string {
  return text
    .replace(LINK, removeCredentials)
    .replace(ENCODED_CREDENTIALS, '$1')
    .replace(PARAMETER, (parameter, before: string, name: string, value: string) =>
      SECRET_NAME.test(name) ? `${before}[redacted:secret]${sentenceEnd(value)}` : parameter,
    )
}

function removeCredentials(url: string, scheme: string, authority: string): string {
  const end = findPasswordEnd(url, authority)
  if (end > 0) return scheme + url.slice(end + 1)
  const afterHost = url.slice(scheme.length + authority.length)
  // "user:12?ss@host": a password can also start like a port. A real port is hardly ever followed by "?" and an "@".
  if (/:\d+$/.test(authority) && /^[?#]/.test(afterHost) && afterHost.includes('@')) {
    return scheme + afterHost.slice(afterHost.lastIndexOf('@') + 1)
  }
  return scheme + authority.slice(authority.lastIndexOf('@') + 1) + afterHost
}

/** What stands after the link and not in it, such as the ")." at the end of a sentence. */
function sentenceEnd(value: string): string {
  let start = value.length
  while (start > 0 && SENTENCE_END.includes(value[start - 1] ?? '')) start--
  return value.slice(start)
}

const HOST = new RegExp(String.raw`:${SLASH}${SLASH}[^\s/?#\\]*`)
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

function isToken(run: string): boolean {
  return /\d/.test(run) && /[g-z]/i.test(run)
}
