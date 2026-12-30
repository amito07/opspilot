import { findStatement } from './sql.js'

// For text that people write. In telemetry, sql.ts removes everything from the first statement on.
//
// The danger is a quote read the wrong way round: then the text between two values is blanked, and the values stay. So
// a quote that could be either opens a value or closes none, and too much is blanked instead.

// A run of equal quotes, with the backslashes that escape it in JSON. Or as a URL or JSON writes it.
const QUOTES = /(?<!\\)(\\*)('+|"+|`+|(?:%27)+|(?:%22)+)|(?<!\\)\\+u0027(?:\\+u0027)*/gi

// Before a quote these are SQL and no word with an apostrophe: LIKE'%x%', DATE'1990-01-01', N'x', _utf8'x'.
const KEYWORD = [
  'i?like|rlike|regexp|escape|in|is|and|or|not|any|all|then|else|when|case|between|values?|select|as|by|from|where|set',
  'to|using|with|returns?|on|having|limit|offset|union|separator|collate|concat|password|identified|default|zone',
  'date|time(?:stamp)?(?:tz)?|datetime|interval|text|(?:var)?char|bytea|jsonb?|uuid|inet|cidr|numeric|binary',
  'e|b|x|n|q|nq|r|rb|br|_[a-z0-9]+',
].join('|')
const AS_WORD = String.raw`(?:^|[^\p{L}\p{N}_]|%[0-9a-f]{2}|\\[nrt])(?:${KEYWORD})`
const AFTER_KEYWORD = new RegExp(`${AS_WORD}$`, 'iu')
const AFTER_KEYWORD_AND_SPACE = new RegExp(String.raw`${AS_WORD}(?:\s|\+|%20)*$`, 'iu')
// What a value follows for certain, with or without spaces.
const COMPARISON = String.raw`(?:[=<>]|%3[c-e])(?:\s|\+|%20)*`
const AFTER_COMPARISON = new RegExp(String.raw`(?:${COMPARISON}|(?<![\p{L}\p{N}_])i?like\s*)$`, 'iu')
const BEFORE_VALUE = new RegExp(
  String.raw`(?:[=<>(|~]|~\*|%3[c-e]|%28|(?<![\p{L}\p{N}_])(?:i?like|in|values|select|and|or))(?:\s|\+|%20)*$`,
  'iu',
)
const LIST_COMMA = /(?:,|%2c)(?:\s|\+|%20)*$/i
// The longest of the texts that the patterns above look at.
const CONTEXT = 40

// What stands after a quote that ends something.
const AFTER_END = /^(?:$|[\s,;:.!?)\]}"'`\\]|%(?:20|2c|3b|29|0a)|\+(?!\d))/i
// Not another quote. In a shell, '"'"' continues the same text.
const ENDS_STATEMENT = new RegExp(`(?!["'\`])${AFTER_END.source}`, 'i')
// 'cause, 'til, 'em and '90s
const SHORT_WORD = /^(?:cause|til|em|\d\ds)(?![\p{L}\p{N}'%_])/iu
// What stands after an empty value.
const EMPTY_ENDS = /^(?:$|[\s,);]|::|\|\||%(?:20|2c|29|3b)|\+(?!\d)|"(?:$|[\s,;)\]}]))/i
// The name of a table or column. Without a single quote, so that no value can hide in it.
const NAME = /(?:"[^"'\n]{1,100}"|`[^`'\n]{1,100}`)/y
// Our own label also follows a quote that never closes, so it does not make that quote a closing one.
const CONTINUES = /^(?:[\p{L}\p{N}_]|\[redacted:)/u
const LABEL = /^\[redacted:[a-z-]+\]$/
// Where a value can still start. Until the last of these, a statement in quotes has not ended for certain.
const VALUE_AHEAD = new RegExp(
  [
    String.raw`(?:[=<>([,|~:]|~\*|%3[c-e]|%28|%2c)(?:\s|\+|%20)*\\*(?:'|%27|u0027)`,
    String.raw`(?:${COMPARISON}|(?<![\p{L}\p{N}_])i?like\s*)\\*(?:"|%22)`,
    String.raw`(?<![\p{L}\p{N}_])(?:i?like|in|values|select|date|interval|time(?:stamp)?)\s*\\*'`,
  ].join('|'),
  'giu',
)

interface Quote {
  /** With its backslashes. */
  text: string
  /** One quote, without them. */
  mark: string
  backslashes: number
  /** How many stand in a row. */
  count: number
  start: number
  end: number
}

/** Blanks the quoted values of the first statement, and what looks like one after it. The rest stays. */
export function redactSqlValues(text: string): string {
  // An encoded quote before a statement counts as a quote, and not as the end of a word. The length stays the same.
  const start = findStatement(text.replace(/%27|\\u0027/gi, (quote) => "'".padStart(quote.length)))
  if (start < 0) return text
  const wrapper = quoteBefore(text, start)
  const lastValue = wrapper ? findLastValue(text, start) : 0

  let result = ''
  let copiedTo = 0
  // Of these quotes, one was not closed. Later ones are not searched for again, which keeps the time linear.
  const unclosed = new Set<string>()
  const quotes = new RegExp(QUOTES)
  quotes.lastIndex = start
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const quote = toQuote(match)
    const before = text.slice(Math.max(0, quote.start - CONTEXT), quote.start)
    const after = text.slice(quote.end, quote.end + CONTEXT)
    if (!isOpening(quote, before, after)) {
      if (wrapper && isPartner(quote, wrapper) && quote.start >= lastValue && ENDS_STATEMENT.test(after)) break
      NAME.lastIndex = quote.end - 1
      if (quote.count === 1 && /[\s(,.]$/.test(before) && NAME.test(text)) quotes.lastIndex = NAME.lastIndex
      continue
    }
    // In a string of SQL, '' stands for each quote of the SQL inside it. Elsewhere it is an empty value.
    const isInside = wrapper?.mark === quote.mark && wrapper.backslashes === quote.backslashes
    const isDoubled = quote.count === 2 && (isInside || !EMPTY_ENDS.test(after))
    const size = quote.mark.length * (isDoubled ? 2 : 1)
    const valueStart = quote.start + quote.backslashes + size
    const key = quote.mark.repeat(isDoubled ? 2 : 1)
    const isShortWord = SHORT_WORD.test(after) && !BEFORE_VALUE.test(before) && !AFTER_KEYWORD.test(before)
    const isCertain =
      !isShortWord &&
      (BEFORE_VALUE.test(before) || LIST_COMMA.test(before) || AFTER_KEYWORD_AND_SPACE.test(before))
    let end = -1
    if (!unclosed.has(key)) {
      end = isDoubled ? findDoubled(text, valueStart, quote, isCertain) : findClosing(text, valueStart, quote, isCertain)
    }
    let next = end + quote.backslashes + size
    if (end < 0) {
      unclosed.add(key)
      // An apostrophe before a short word. Not if a value that was cut off is likely.
      if (isShortWord) continue
      const lineEnd = text.indexOf('\n', valueStart)
      end = next = lineEnd < 0 ? text.length : lineEnd
    }
    // A label from an earlier step says more.
    if (!LABEL.test(text.slice(valueStart, end))) {
      result += `${text.slice(copiedTo, valueStart)}[redacted:value]`
      copiedTo = end
    }
    quotes.lastIndex = next
  }
  return result + text.slice(copiedTo)
}

function toQuote(match: RegExpExecArray): Quote {
  const [text, slashes = '', run = ''] = match
  const position = { text, start: match.index, end: match.index + text.length }
  // \u0027 is read as a quote without backslashes. All of them look the same.
  if (!run) {
    const mark = /^\\+u0027/i.exec(text)?.[0] ?? text
    return { ...position, mark, backslashes: 0, count: text.split(/u0027/i).length - 1 }
  }
  const mark = run.startsWith('%') ? run.slice(0, 3) : run.slice(0, 1)
  return { ...position, mark, backslashes: slashes.length, count: run.length / mark.length }
}

/** The quote directly before the statement, if there is one: psql -c 'SELECT ...' */
function quoteBefore(text: string, start: number): Quote | null {
  const match = /(?<!\\)(\\*)(["'`]|%27|%22)$|(?<!\\)\\+u0027$/i.exec(text.slice(Math.max(0, start - CONTEXT), start))
  return match && toQuote(match)
}

function isPartner(quote: Quote, wrapper: Quote): boolean {
  return quote.mark === wrapper.mark && quote.backslashes === wrapper.backslashes && quote.count === 1
}

function findLastValue(text: string, start: number): number {
  let last = 0
  VALUE_AHEAD.lastIndex = start
  while (VALUE_AHEAD.test(text)) last = VALUE_AHEAD.lastIndex
  return last
}

function isOpening({ mark }: Quote, before: string, after: string): boolean {
  // Double quotes hold a value only after a comparison. Elsewhere they name a column, or quote prose.
  if (mark === '"' || mark === '%22') return AFTER_COMPARISON.test(before)
  if (mark === '`') return false
  // "this date's", "a time's"
  if (AFTER_KEYWORD.test(before)) return !/^s(?:[\s.,;:!?)]|$)/i.test(after)
  // No value can stand here, so this ends a quoted statement.
  if (/(?:[);]|%29|%3b)$/i.test(before)) return false
  if (/(?:%(?!2[27])[0-9a-f]{2}|\\[nrt])$/i.test(before)) return true
  // The end of a sentence, or of a quoted name.
  if (/(?:[.!?%}\]"'`]|%2[27])$/.test(before)) return !AFTER_END.test(after)
  // "didn't", "the users' table", "5' later". Before anything else, a word stands for a keyword that is not known here.
  if (/[\p{L}\p{N}_]$/u.test(before)) {
    return /^[%+\-\d_[{(*#@/]/.test(after) && !/^%(?:20|2c|3b|29|0a)|^\+(?!\d)/i.test(after)
  }
  return true
}

/**
 * Where the value ends, or -1. A doubled or escaped quote belongs to it. So does one before a letter or digit: it is
 * an apostrophe, or it opens the next value because this one ended with a backslash.
 */
function findClosing(text: string, start: number, { mark, backslashes }: Quote, isCertain: boolean): number {
  const opening = '\\'.repeat(backslashes) + mark
  const quotes = new RegExp(String.raw`(?<!\\)(\\*)${mark.replace(/\\/g, '\\\\')}`, 'gi')
  quotes.lastIndex = start
  // Set once a quote did not count as the end but could be one. Then the next quote may open another value. Not every
  // database escapes with a backslash, for example: dir = 'C:\', phone = '+49 123'
  let mayHaveEnded = !isCertain
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const count = match[1]?.length ?? 0
    if (count % (2 * (backslashes + 1)) !== backslashes) {
      mayHaveEnded = true
      continue
    }
    const before = text.slice(Math.max(start, match.index - CONTEXT), match.index)
    const after = text.slice(quotes.lastIndex, quotes.lastIndex + CONTEXT)
    if (mayHaveEnded && (BEFORE_VALUE.test(before) || LIST_COMMA.test(before))) continue
    if (text.startsWith(opening, quotes.lastIndex)) quotes.lastIndex += opening.length
    else if (CONTINUES.test(after)) mayHaveEnded = true
    // This may open the next value: LIKE'a' or b LIKE'%c%'
    else if (AFTER_KEYWORD.test(before) && !AFTER_END.test(after) && !EMPTY_ENDS.test(after)) mayHaveEnded = true
    else return match.index + count - backslashes
  }
  return -1
}

/** Where a value ends that started with a doubled quote, or -1. The third of three ends the string around it. */
function findDoubled(text: string, start: number, { mark, backslashes }: Quote, isCertain: boolean): number {
  const quotes = new RegExp(QUOTES)
  quotes.lastIndex = start
  let mayHaveEnded = !isCertain // as in `findClosing`
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const quote = toQuote(match)
    if (quote.mark.toLowerCase() !== mark.toLowerCase() || quote.count < 2 || quote.count > 3) continue
    const after = text.slice(quote.end, quote.end + CONTEXT)
    const before = text.slice(Math.max(start, quote.start - CONTEXT), quote.start)
    if (mayHaveEnded && (BEFORE_VALUE.test(before) || LIST_COMMA.test(before))) continue
    if (!CONTINUES.test(after)) return quote.start + quote.backslashes - backslashes
    mayHaveEnded = true
  }
  return -1
}
