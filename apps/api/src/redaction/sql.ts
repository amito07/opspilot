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
export function findStatement(text: string): number {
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
