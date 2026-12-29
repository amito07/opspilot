const OPENING_QUOTE = /[bu]?(\\*)(["'`])/y
const BRACKETS: Record<string, string> = { '[': ']', '{': '}', '(': ')' }

// `Bearer abc` is one value. The parameters of the longer schemes fill the rest of the line.
const SCHEME = /(?:bearer|basic|token|api-?key|negotiate|ntlm|jwt)(?:[ \t]|%20|\+)+(?=[^\s"'\\])/iy
const LONG_SCHEME = /(?:digest|oauth|signature|hawk|aws4-[\w-]{1,30})[ \t]+\w+=[^\n]*/iy
const COOKIES = /[^\s=;,"'\\]+=[^\s;"\\]*(?:;[ \t]*[^\s=;"\\]+(?:=[^\s;"\\]*)?)*/y

// A separator ends the value only if something new starts after it, because passwords contain them too.
const WORD =
  /(?:[^\s,;&"'`\\]|[,;](?!\s|$|\\*["'`]|[\w.-]{1,64}[ ]?[:=])|&(?![\w.[\]%-]{1,64}=)|\\*["'`](?=\w)|\\+(?!["'`\\]))+/y

/** The part of `text` to replace. Quotes around a value are not included, so that JSON stays readable. */
export function findValue(text: string, start: number, isCookie: boolean): { start: number; end: number } {
  const quote = matchAt(OPENING_QUOTE, text, start)
  if (quote) {
    const inside = start + quote[0].length
    return { start: inside, end: findClosingQuote(text, inside, quote[1]?.length ?? 0, quote[2] ?? '') }
  }
  const bracketEnd = text[start] !== undefined && text[start] in BRACKETS ? findClosingBracket(text, start) : start
  const special = matchAt(LONG_SCHEME, text, start) ?? (isCookie ? matchAt(COOKIES, text, start) : null)
  if (special) return { start, end: start + special[0].length }
  const word = bracketEnd + (matchAt(SCHEME, text, bracketEnd)?.[0].length ?? 0)
  return { start, end: word + (matchAt(WORD, text, word)?.[0].length ?? 0) }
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
