// In JSON or a URL, the character before a word can belong to an escaped line break or space.
const WORD_START = String.raw`(?:(?<![a-z0-9_])|(?<=\\[nrt]|%20|%0a|%09))`
const GAP = String.raw`(?:\s|\+|\\[nrt]|%20|%0a|%09|/\*[^*]{0,100}\*/)+`

const SELECT = pattern(String.raw`select(?![a-z0-9_])`)
const FROM = pattern(String.raw`from(?![a-z0-9_])`)
const UPDATE = pattern(String.raw`update(?![a-z0-9_])`)
const SET = pattern(String.raw`set(?![a-z0-9_])`)
// These say enough on their own.
const OTHER = pattern(
  [
    `(?:insert|replace|merge)${GAP}into`,
    `delete${GAP}from`,
    `(?:create|alter|drop|truncate)${GAP}(?:table|user|role|database)`,
    `select${GAP}(?:\\*|\\d|'|[\\w.]{1,100}\\()`,
  ].join('|'),
)

/** Removes everything from the first statement on, because its end cannot be found reliably. */
export function redactSql(text: string): string {
  const starts = [pairStart(text, SELECT, FROM), pairStart(text, UPDATE, SET), text.search(OTHER)]
  const found = starts.filter((start) => start >= 0)
  return found.length > 0 ? `${text.slice(0, Math.min(...found))}[redacted:sql]` : text
}

/** Looks for each word once. One pattern for both would search the rest of the text again and again. */
function pairStart(text: string, first: RegExp, second: RegExp): number {
  const start = text.search(first)
  return start >= 0 && text.slice(start).search(second) >= 0 ? start : -1
}

function pattern(words: string): RegExp {
  return new RegExp(`${WORD_START}(?:${words})`, 'i')
}
