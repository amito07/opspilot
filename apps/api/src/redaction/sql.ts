// "select", "update" and "from" are also English, so a statement must have the shape of SQL, not only its words.

// In JSON or a URL, the character before a word can belong to an escaped line break or space.
const WORD_START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]|%20|%0[aA]|%09))`
const WORD_END = '(?![A-Za-z0-9_])'
const GAP = String.raw`(?:\s|\+|\\[nrt]|%20|%0a|%09|/\*[^*]*\*/)+`

// No part of a name may match what GAP matches, or a long gap could be divided in many ways.
const IDENTIFIER = String.raw`(?:[\w$#@:]|[^\0-\x7f\s])+`
// Our own replacement is not a name, or scrubbing again would also remove the words before it.
const QUOTED = String.raw`(?!\[redacted:sql\])\\*["\x60\[][^"\x60\[\]\\\n]+\\*["\x60\]]`
const NAME = `(?:${IDENTIFIER}|${QUOTED})`
// No spaces around the dot, although SQL allows them: "select a .csv file from" is a sentence.
const TABLE = String.raw`${NAME}(?:\.${NAME}){0,3}`
// A quoted name needs no space after it.
const AFTER_NAME = String.raw`(?:${GAP}|(?<=["\x60\]]))`
const ALIAS = `(?:${GAP}(?:as${GAP})?${NAME})?`

const SELECT_LIST = [
  String.raw`\*`,
  String.raw`\d`,
  String.raw`\\*["'\x60\[]`,
  // "one. The answer from" is a sentence, "u.name" is not.
  String.raw`${IDENTIFIER}(?:\(|\.[\w"*\x60\[\\]|(?:${GAP})?,|${GAP}(?:as|from)${WORD_END})`,
].join('|')
const SELECT = pattern(
  String.raw`select${GAP}(?:(?:distinct|all|top${GAP}\(?\d{1,9}\)?)${GAP})?(?:${SELECT_LIST})`,
)
const FROM = pattern(`from${WORD_END}`)
const UPPER_SELECT = new RegExp(`${WORD_START}SELECT${WORD_END}`)
const UPPER_FROM = new RegExp(`${WORD_START}FROM${WORD_END}`)

const OTHER = [
  pattern(
    `update${GAP}(?:(?:only|ignore|low_priority)${GAP}){0,2}${TABLE}${ALIAS}${AFTER_NAME}set${GAP}${TABLE}(?:${GAP})?(?:=|%3d)`,
  ),
  pattern(
    `(?:insert|replace)${GAP}(?:(?:or${GAP}[a-z]{1,10}|ignore|low_priority|high_priority|delayed)${GAP}){0,2}into${GAP}` +
      String.raw`${TABLE}(?:${GAP}as${GAP}${NAME})?(?:(?:${GAP})?\(|${AFTER_NAME}(?:values|select|default|set)${WORD_END})`,
  ),
  pattern(
    `delete${GAP}from${GAP}(?:only${GAP})?${TABLE}${ALIAS}` +
      String.raw`(?:${AFTER_NAME}(?:where|using|returning)${WORD_END}|\s*(?:;|$))`,
  ),
  pattern(String.raw`merge${GAP}into${GAP}${TABLE}${ALIAS}${AFTER_NAME}using(?:${GAP})?\(`),
  // A call needs no FROM: SELECT set_config('app.user', 'x').
  new RegExp(String.raw`${WORD_START}SELECT\s+(?:'|[\w.]+\()`),
]

/** Removes everything from the first statement on, because its end cannot be found reliably. */
export function redactSql(text: string): string {
  const start = findStatement(text)
  return start >= 0 ? `${text.slice(0, start)}[redacted:sql]` : text
}

/** Where the first statement starts, or -1. */
function findStatement(text: string): number {
  const starts = [
    pairStart(text, UPPER_SELECT, UPPER_FROM),
    pairStart(text, SELECT, FROM),
    ...OTHER.map((statement) => text.search(statement)),
  ]
  const found = starts.filter((start) => start >= 0)
  return found.length > 0 ? Math.min(...found) : -1
}

/** Looks for each word once. One pattern for both would search the rest of the text again and again. */
function pairStart(text: string, first: RegExp, second: RegExp): number {
  const start = text.search(first)
  return start >= 0 && text.slice(start).search(second) >= 0 ? start : -1
}

function pattern(words: string): RegExp {
  return new RegExp(`${WORD_START}(?:${words})`, 'i')
}

// A quote after a letter or digit is an apostrophe, as in "didn't". Except after N'x' and similar prefixes of SQL,
// and after an escaped line break or space. After ")" or ";" no value can stand, so there it ends a quoted statement.
const NO_APOSTROPHE = String.raw`(?:(?<![\p{L}\p{N}\\);])|(?<=(?<![\p{L}\p{N}_])[nebx]|\\[rt]|%[0-9a-f]{2}))`
// Double quotes hold a value only after a comparison. Elsewhere they name a column, or quote prose.
const COMPARISON = String.raw`(?:[=<>]|%3[c-e])(?:\s|\+|%20)*`
// Each quote with the backslashes before it, because JSON inside a text escapes them. Or a quote as a URL or JSON
// writes it.
const OPENING_QUOTE = new RegExp(
  [
    String.raw`${NO_APOSTROPHE}\\*'`,
    String.raw`(?<!\\)\\*"(?<=${COMPARISON}\\*")`,
    '(?<![);])%27',
    String.raw`%22(?<=${COMPARISON}%22)`,
    String.raw`(?<![\\);])\\+u0027`,
  ].join('|'),
  'giu',
)
// Our own label also follows a quote that never closes, so it does not make that quote a closing one.
const CONTINUES = /[\p{L}\p{N}_]|\[redacted:/uy
const LABEL = /^\[redacted:[a-z-]+\]$/

/** Blanks the quoted values from the first statement on, and keeps the rest: people write about it afterwards. */
export function redactSqlValues(text: string): string {
  const start = findStatement(text)
  if (start < 0) return text
  let result = ''
  let copiedTo = 0
  // Of these quotes, one was not closed. Later ones are not searched for again, which keeps the time linear.
  const unclosed = new Set<string>()
  OPENING_QUOTE.lastIndex = start
  for (let match = OPENING_QUOTE.exec(text); match; match = OPENING_QUOTE.exec(text)) {
    const valueStart = OPENING_QUOTE.lastIndex
    const [, backslashes = '', quote = ''] = /^(\\*)(.+)$/.exec(match[0]) ?? []
    let end = unclosed.has(quote) ? -1 : findClosingQuote(text, valueStart, backslashes.length, quote)
    let next = end + match[0].length
    if (end < 0) {
      unclosed.add(quote)
      const lineEnd = text.indexOf('\n', valueStart)
      end = next = lineEnd < 0 ? text.length : lineEnd
    }
    // A label from an earlier step says more.
    if (!LABEL.test(text.slice(valueStart, end))) {
      result += `${text.slice(copiedTo, valueStart)}[redacted:value]`
      copiedTo = end
    }
    OPENING_QUOTE.lastIndex = next
  }
  return result + text.slice(copiedTo)
}

/**
 * Where the value ends, or -1. A doubled or escaped quote belongs to it. So does one before a letter or digit: it is
 * an apostrophe, or it opens the next value because this one ended with a backslash.
 */
function findClosingQuote(text: string, start: number, backslashes: number, quote: string): number {
  const opening = '\\'.repeat(backslashes) + quote
  const quotes = new RegExp(String.raw`(?<!\\)(\\*)${quote}`, 'gi')
  quotes.lastIndex = start
  // Not every database escapes with a backslash, so this value may have ended there: dir = 'C:\', phone = '+49 123'
  let mayHaveEnded = false
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const count = match[1]?.length ?? 0
    if (count % (2 * (backslashes + 1)) !== backslashes) {
      mayHaveEnded = true
      continue
    }
    if (mayHaveEnded && /[\s,(=]/.test(text[match.index - 1] ?? '')) continue
    CONTINUES.lastIndex = quotes.lastIndex
    if (text.startsWith(opening, quotes.lastIndex)) quotes.lastIndex += opening.length
    else if (!CONTINUES.test(text)) return match.index + count - backslashes
  }
  return -1
}
