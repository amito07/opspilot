import { findStatement } from './sql.js'

// For text that people write. In telemetry, sql.ts removes everything from the first statement on.
//
// The danger is a quote read the wrong way round: then the text between two values is blanked, and the values stay. So
// a quote that could be either opens a value or closes none, and too much is blanked instead.

// A run of equal quotes, with the backslashes that escape it in JSON. Or as a URL or JSON writes it.
const QUOTES = /(?<!\\)(\\*)('+|"+|`+|(?:%27)+|(?:%22)+)|(?<!\\)\\+u0027(?:\\+u0027)*/gi

// Before a quote these are SQL and no word with an apostrophe: LIKE'%x%', DATE'1990-01-01', N'x', _utf8'x'.
const KEYWORD = [
  'i?like|rlike|regexp|escape|in|is|and|or|not|any|all|then|else|when|case|between|select|as|by|from|where|set',
  'to|using|with|return|on|having|limit|offset|union|separator|collate|concat|password|identified|default|zone',
  'date|time(?:stamp)?(?:tz)?|datetime|interval|text|(?:var)?char|bytea|jsonb?|uuid|inet|cidr|numeric|binary',
  'e|b|x|n|q|nq|r|rb|br|_[a-z0-9]+',
].join('|')
const AS_WORD = String.raw`(?:^|[^\p{L}\p{N}_]|%[0-9a-f]{2}|\\[nrt])(?:${KEYWORD})`
const AFTER_KEYWORD = new RegExp(`${AS_WORD}$`, 'iu')
const AFTER_KEYWORD_AND_SPACE = new RegExp(String.raw`${AS_WORD}(?:\s|\+|%20)*$`, 'iu')
// What a value follows for certain, with or without spaces.
const COMPARISON = String.raw`(?:[=<>]|%3[c-e])(?:\s|\+|%20)*`
const AFTER_COMPARISON = new RegExp(
  String.raw`(?:${COMPARISON}|(?<![\p{L}\p{N}_])(?:i?like|identified\s+(?:with\s+\S{1,30}\s+)?(?:by|as))\s*)$`,
  'iu',
)
const BEFORE_VALUE = new RegExp(
  String.raw`(?:[=<>(|~]|~\*|%3[c-e]|%28|(?<![\p{L}\p{N}_])i?like)(?:\s|\+|%20)*$`,
  'iu',
)
// A statement can end with a column called "date" or a table called "e". Here it cannot.
const NEEDS_VALUE = /(?:[=<>(|~+-]|(?<![\w])(?:i?like|and|or|between|select|then|else|when|not|is|in))(?:\s*\w+)?$/i
const LIST_COMMA = /(?:,|%2c)(?:\s|\+|%20)*$/i
// The longest of the texts that the patterns above look at.
const CONTEXT = 64

// What stands after a quote that ends something.
const AFTER_END = /^(?:$|[\s,;:.!?)\]}"'`\\]|%(?:20|2c|3b|29|0a)|\+(?!\d))/i
// Not another quote. In a shell, '"'"' continues the same text.
const ENDS_STATEMENT = new RegExp(`(?!["'\`])${AFTER_END.source}`, 'i')
// 'cause, 'til, 'em, 'twas, '90s, and '99 before a comma or the like. '49 170 can be a phone number that was cut off.
const SHORT_WORD = /^(?:(?:cause|til|em|twas|\d\ds)(?![\p{L}\p{N}'%_])|\d\d[.,;:!?)](?:\s|$))/iu
// What stands after an empty value.
const EMPTY_ENDS = /^(?:$|[\s,);]|\.(?:\s|$)|::|\|\||%(?:20|2c|29|3b)|\+(?!\d)|["`](?:$|[\s.,:;)\]}]))/i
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
    String.raw`(?<![\p{L}\p{N}_])(?:i?like|select|date|interval|time(?:stamp)?)\s*\\*'`,
  ].join('|'),
  'giu',
)

// These hold a password, but telemetry keeps them.
const USER_STATEMENT =
  /(?<!\w)(?:(?:(?:create|alter)\s+(?:user|role)|grant)\s(?=[^;]{0,200}\sidentified\s+(?:by|with|as)\s)|set\s+password\s+for\s(?=[^;=]{0,200}=))/i
// Finding a statement reads the whole text. After this many, everything counts as SQL, which keeps the time linear.
const MAX_STATEMENTS = 10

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

/** Blanks the quoted values of every statement, and what looks like one after it. The rest stays. */
export function redactSqlValues(text: string): string {
  const starts = findStatements(text)
  if (starts[0] === undefined) return text
  // Set while in a statement that a quote stands before: psql -c 'SELECT ...'
  let wrapper = quoteBefore(text, starts[0])
  let lastValue = findLastValue(text, starts)

  let result = ''
  let copiedTo = 0
  // Of these quotes, one was not closed. Later ones are not searched for again, which keeps the time linear.
  const unclosed = new Set<string>()
  const quotes = new RegExp(QUOTES)
  quotes.lastIndex = starts[0]
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    const quote = toQuote(match)
    const before = text.slice(Math.max(0, quote.start - CONTEXT), quote.start)
    const after = text.slice(quote.end, quote.end + CONTEXT)
    // Another statement in quotes.
    if (starts.includes(quote.end) && quote.count === 1 && !BEFORE_VALUE.test(before) && !LIST_COMMA.test(before)) {
      wrapper = quote
      lastValue = findLastValue(text, starts.slice(starts.indexOf(quote.end)))
      continue
    }
    const mayEnd = wrapper !== null && isPartner(quote, wrapper) && quote.end >= lastValue && ENDS_STATEMENT.test(after)
    // The statement ends with a name such as "date", or with an empty value: ''''' in SQL inside a string.
    const isLast = mayEnd && (quote.count > 1 || !NEEDS_VALUE.test(before))
    if (isLast || !isOpening(quote, before, after)) {
      if (mayEnd) {
        // Text by people follows, up to the next statement.
        const next = starts.find((start) => start >= quote.end)
        if (next === undefined && starts.length < MAX_STATEMENTS) break
        if (next !== undefined) {
          wrapper = quoteBefore(text, next)
          lastValue = findLastValue(text, starts.slice(starts.indexOf(next)))
          quotes.lastIndex = next
        }
        continue
      }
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
  return quote.mark === wrapper.mark && quote.backslashes === wrapper.backslashes && quote.count % 4 === 1
}

/** Where the last value of the first of these statements can start. */
function findLastValue(text: string, starts: number[]): number {
  const limit = starts[1] ?? text.length
  let last = 0
  VALUE_AHEAD.lastIndex = starts[0] ?? 0
  while (VALUE_AHEAD.test(text) && VALUE_AHEAD.lastIndex < limit) last = VALUE_AHEAD.lastIndex
  return last
}

function findStatements(text: string): number[] {
  // An encoded quote before a statement counts as a quote, and not as the end of a word. The length stays the same.
  let rest = text.replace(/%27|\\u0027/gi, (quote) => "'".padStart(quote.length))
  const starts: number[] = []
  while (starts.length < MAX_STATEMENTS) {
    const found = [findStatement(rest), rest.search(USER_STATEMENT)].filter((start) => start >= 0)
    if (found.length === 0) break
    const start = Math.min(...found)
    starts.push(text.length - rest.length + start)
    rest = rest.slice(start + 'merge'.length)
  }
  return starts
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
  // "5' later", "a 5'-10' window"
  if (/\d$/.test(before)) return false
  // "didn't", "the users' table". Before anything else, a word stands for a keyword that is not known here.
  if (/[\p{L}_]$/u.test(before)) {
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
