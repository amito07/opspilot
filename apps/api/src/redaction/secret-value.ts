const OPENING_QUOTE = /[bu]?(\\*)(["'`])/y
const BRACKETS: Record<string, string> = { '[': ']', '{': '}', '(': ')' }

// `Bearer abc` is one value. The parameters of the longer schemes fill the rest of the line.
const SCHEME = /(?:bearer|basic|token|api-?key|negotiate|ntlm|jwt)(?:[ \t]|%20|\+)+(?=[^\s"'\\])/iy
const LONG_SCHEME = /(?:digest|oauth|signature|hawk|aws4-[\w-]{1,30})[ \t]+\w+=[^\n]*/iy
// In an authorization header, any word followed by another is a scheme with its credential or parameters.
const ANY_SCHEME = /[^\s,;"'`\\]+[ \t]+/y
const PARAMETERS = /[\w-]+=(?:\\*"[^"\n]*"?|[^\s,"]*)(?:[ \t]*,[ \t]*[\w-]+=(?:\\*"[^"\n]*"?|[^\s,"]*))*/y
const COOKIES = /[^\s=;,"'\\]+=[^\s;"\\]*(?:;[ \t]*[^\s=;"\\]+(?:=[^\s;"\\]*)?)*/y

// A separator ends the value only if something new starts after it, because passwords contain them too.
const WORD =
  /(?:[^\s,;&"'`\\]|[,;](?!\s|$|\\*["'`]|[\w.-]{1,64}[ ]?[:=])|&(?![\w.[\]%-]{1,64}=)|\\*["'`](?=\w)|\\+(?!["'`\\]))+/y

/** The part of `text` to replace. Quotes around a value are not included, so that JSON stays readable. */
export function findValue(text: string, start: number, name: string): { start: number; end: number } {
  const quoted = findQuoted(text, start)
  if (quoted) return quoted
  // These come before the bracket: searching for its end and then not using it could repeat for every value.
  const special = matchEnd(LONG_SCHEME, text, start) ?? (/cookie$/i.test(name) ? matchEnd(COOKIES, text, start) : null)
  if (special !== null) return { start, end: special }
  if ((text[start] ?? '') in BRACKETS) return { start, end: findWordEnd(text, findClosingBracket(text, start)) }

  const isAuthorization = /^authorization$/i.test(name)
  const credential = matchEnd(isAuthorization ? ANY_SCHEME : SCHEME, text, start) ?? start
  if (isAuthorization && credential > start) {
    const end = findQuoted(text, credential)?.end ?? matchEnd(PARAMETERS, text, credential)
    if (end !== null) return { start, end }
  }
  return { start, end: findWordEnd(text, credential) }
}

function findQuoted(text: string, start: number): { start: number; end: number } | null {
  const quote = matchAt(OPENING_QUOTE, text, start)
  if (!quote) return null
  const inside = start + quote[0].length
  return { start: inside, end: findClosingQuote(text, inside, quote[1]?.length ?? 0, quote[2] ?? '') }
}

function findWordEnd(text: string, start: number): number {
  return matchEnd(WORD, text, start) ?? start
}

/**
 * The index of the quote that ends a string, or the end of the text if it was cut off.
 *
 * JSON inside JSON escapes its quotes, so a string opened by `\"` is closed by `\"`, while `\\\"` is a
 * quote inside it. A quote followed by a word is an apostrophe, and a doubled quote is an escaped one.
 * A quote followed by a colon ends the name of another field, so the string was cut off before it.
 */
function findClosingQuote(text: string, start: number, backslashes: number, quote: string): number {
  const quotes = new RegExp(String.raw`(?<!\\)(\\*)${quote}`, 'g')
  quotes.lastIndex = start
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const count = match[1]?.length ?? 0
    if (count % (2 * (backslashes + 1)) !== backslashes) continue
    const isEmpty = match.index === start
    if (!isEmpty && text[quotes.lastIndex] === quote) quotes.lastIndex++
    else if (!/[\w:]/.test(text[quotes.lastIndex] ?? '')) return match.index + count - backslashes
  }
  return text.length
}

/** Just after the bracket that closes the one at `start`, or the end of the text if there is none. */
function findClosingBracket(text: string, start: number): number {
  const open = text[start] ?? ''
  const close = BRACKETS[open]
  const parts = /(?<![\w\\])(\\*)(["'`])|[[\]{}()]/g
  parts.lastIndex = start
  let depth = 0
  for (let part = parts.exec(text); part; part = parts.exec(text)) {
    if (part[2]) parts.lastIndex = findClosingQuote(text, parts.lastIndex, part[1]?.length ?? 0, part[2]) + 1
    else if (part[0] === open) depth++
    else if (part[0] === close && --depth === 0) return parts.lastIndex
  }
  return text.length
}

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index
  return pattern.exec(text)
}

function matchEnd(pattern: RegExp, text: string, index: number): number | null {
  return matchAt(pattern, text, index) ? pattern.lastIndex : null
}
