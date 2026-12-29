const OPENING_QUOTE = /[bu]?(\\*)(["'`])/y
const BRACKETS: Record<string, string> = { '[': ']', '{': '}', '(': ')' }

// `Bearer abc` is one value. The parameters of the longer schemes fill the rest of the line.
const SCHEME = /(?:bearer|basic|token|api-?key|negotiate|ntlm|jwt)(?:[ \t]|%20|\+)+(?=[^\s"'\\])/iy
const LONG_SCHEME = /(?:digest|oauth|signature|hawk|aws4-[\w-]{1,30})[ \t]+\w+=[^\n]*/iy
// In an authorization header, any word followed by another is a scheme with its credential or parameters.
// It has no character that AUTHORIZATION_WORD stops at, so that a failed attempt reads no further than the value goes.
const ANY_SCHEME = /[^\s,;"'`\\]+[ \t]+/y
const PARAMETER = String.raw`[\w-]+=(?:\\*"[^"\n]*"?|(?:[^\s,"\\]|\\+(?!["\\]))*)`
const PARAMETERS = new RegExp(String.raw`${PARAMETER}(?:[ \t]*,[ \t]*${PARAMETER})*`, 'y')
// Everything up to the end of the last pair, whether it has a "=" or not. A quote around one cookie's value
// is followed by the value or by ";". Any other quote, escaped or not, ends the string that holds the header.
const COOKIE_PART = String.raw`(?:[^\s;"\\]|\\+(?!["\\])|\\*"(?=[\w;]))`
const COOKIES = new RegExp(String.raw`(?!,(?:\s|$))${COOKIE_PART}*(?:;[ \t]*${COOKIE_PART}+)*`, 'y')

// A separator ends the value only if something new starts after it, because passwords contain them too.
const WORD_PARTS = String.raw`[^\s,;&"'\x60\\]|[,;](?!\s|$|\\*["'\x60]|[\w.-]{1,64}[ ]?[:=])|\\*["'\x60](?=\w)|\\+(?!["'\x60\\])`
const WORD = new RegExp(String.raw`(?:${WORD_PARTS}|&(?![\w.[\]%-]{1,64}=))+`, 'y')
const AUTHORIZATION_WORD = new RegExp(`(?:${WORD_PARTS}|&)+`, 'y')

/** The part of `text` to replace. Quotes around a value are not included, so that JSON stays readable. */
export function findValue(text: string, start: number, name: string): { start: number; end: number } {
  const quoted = findQuoted(text, start)
  if (quoted) return quoted
  // Each search below is used once it succeeds, and a failed one reads no further than the word after it.
  // Searching further and then not using the result would repeat for every value.
  const rest = /cookie$/i.test(name) ? COOKIES : /^authorization$/i.test(name) ? AUTHORIZATION_WORD : WORD
  if ((text[start] ?? '') in BRACKETS) return { start, end: findEnd(rest, text, findClosingBracket(text, start)) }
  const parameters = matchEnd(LONG_SCHEME, text, start)
  if (parameters !== null) return { start, end: parameters }

  const isAuthorization = rest === AUTHORIZATION_WORD
  const credential = findEnd(isAuthorization ? ANY_SCHEME : SCHEME, text, start)
  if (isAuthorization && credential > start) {
    const end = findQuoted(text, credential)?.end ?? matchEnd(PARAMETERS, text, credential)
    if (end !== null) return { start, end }
  }
  return { start, end: findEnd(rest, text, credential) }
}

function findEnd(pattern: RegExp, text: string, start: number): number {
  return matchEnd(pattern, text, start) ?? start
}

function findQuoted(text: string, start: number): { start: number; end: number } | null {
  const quote = matchAt(OPENING_QUOTE, text, start)
  if (!quote) return null
  const inside = start + quote[0].length
  return { start: inside, end: findClosingQuote(text, inside, quote[1]?.length ?? 0, quote[2] ?? '') }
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
