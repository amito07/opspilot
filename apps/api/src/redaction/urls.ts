// `\\u0026` is how some JSON writers escape "&". A quote ends the query unless a word continues after it.
const QUERY = String.raw`(?:[^\s"'\\]|\\+u[0-9a-f]{4}|'(?=[\w%&=]))*`

// Schemes whose URLs hold no credentials, but may hold an "@", as in "webpack://app/node_modules/@scope".
const OTHER_SCHEME = /(?<!https?|wss?|file|webpack|webpack-internal):\/\/(?!\/)/i

export function redactConnectionStrings(text: string): string {
  return text.replace(/[^\s"]+/g, redactCredentials)
}

/** Passwords may contain any character, so everything up to the last "@" of the word goes. */
function redactCredentials(word: string): string {
  const scheme = word.search(OTHER_SCHEME)
  if (scheme >= 0) return replaceBetween(word, scheme + 3, word.lastIndexOf('@'))
  // The Go form, which has no scheme: user:password@tcp(host:3306)/name
  const address = word.search(/@(?:tcp|udp|unix)\(/)
  const colon = word.search(/(?<!\[redacted):/)
  return colon >= 0 ? replaceBetween(word, colon + 1, address) : word
}

function replaceBetween(word: string, start: number, end: number): string {
  return end > start ? `${word.slice(0, start)}[redacted:credentials]${word.slice(end)}` : word
}

// Some JSON writers escape "/" as "\/". A second URL in the same word is matched on its own.
export const SLASH = String.raw`\\*\/`
const ABSOLUTE = new RegExp(
  String.raw`((?:https?|wss?):${SLASH}${SLASH})` +
    String.raw`((?:(?!(?:https?|wss?):)[^\s"/?#\\])*)` + // user, password, host and port
    String.raw`((?:\\*\/(?:(?!(?:https?|wss?):)(?:[^\s"?#\\]|\\+\/))*)?)` + // path
    `(?:[?#]${QUERY})?`,
  'gi',
)
const ROOTED = new RegExp(
  String.raw`(?<=^|[\s"'\x60(=[,:>{|])(\\*\/(?!\\*\/)(?:[^\s"?#\\]|\\+\/)*)(?:[?#]${QUERY})?`,
  'gi',
)
const ANY_QUERY = new RegExp(String.raw`(?:\?|%3f)(?=(?:[^\s"'&=?%\\]|\\+u[0-9a-f]{4})+(?:=|%3d))${QUERY}`, 'gi')

/** Drops credentials, query and fragment, and replaces IDs in the path with `{id}`. */
export function redactUrls(text: string): string {
  return text
    .replace(ABSOLUTE, redactUrl)
    .replace(ROOTED, (_, path: string) => replaceIds(path, FILE_NAME))
    .replace(ANY_QUERY, '')
}

function redactUrl(url: string, scheme: string, authority: string, path: string): string {
  const end = findPasswordEnd(url, authority)
  if (end > 0) return redactUrls(scheme + url.slice(end + 1))
  return scheme + authority.slice(authority.lastIndexOf('@') + 1) + replaceIds(path)
}

/** The "@" in "user:pa/ss@host", where what looks like a port is the start of a password that contains a slash, or -1. */
export function findPasswordEnd(url: string, authority: string): number {
  const isPassword =
    !authority.includes('@') && !authority.startsWith('[') && /:\d{0,5}[^\d\s)\]}>'`,;.:]/.test(authority)
  return isPassword ? url.lastIndexOf('@') : -1
}

const SEGMENT = /[\w%~+=$!-]+(?:\.[\w%~+=$!-]+)*/g
const ID = /^(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=\D*\d).{16,})$/i
// Without a host, a path may name a source file, as stack traces do.
const FILE_NAME = /\.[a-z]{1,5}$/i
// The line and column in "index.js:10:5" are not IDs.
const FILE_POSITION = /\.[a-z]{1,5}:(?:\d+:)?$/i

/** `keep` lists segments that stay even when they look like IDs. */
export function replaceIds(path: string, keep?: RegExp): string {
  return path.replace(SEGMENT, (segment, offset: number) => {
    if (!ID.test(segment) || keep?.test(segment)) return segment
    return FILE_POSITION.test(path.slice(Math.max(0, offset - 20), offset)) ? segment : '{id}'
  })
}
