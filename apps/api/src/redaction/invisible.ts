const ESCAPE = '\u001b'
const LINE_SEPARATORS = /[\u2028\u2029]/g
// Every other space, such as U+00A0. U+FEFF counts as one too, but it has no width and is removed below.
const UNUSUAL_SPACES = /[^\S\t\n\r \ufeff]/g
// eslint-disable-next-line no-control-regex
const INVISIBLE_EXCEPT_ESCAPE = /(?![\t\n\u001b])[\p{Cc}\p{Cf}]/gu
// Terminal colors, as raw characters or as JSON escapes: "password\u001b[0m=x".
const ESCAPES = [ESCAPE, '\\u001b', '\\x1b']

/**
 * Leaves only spaces, tabs and line breaks between words, so that no other character can hide a secret there.
 * Also makes the text storable: Postgres refuses NUL and half of a surrogate pair.
 */
export function removeInvisible(text: string): string {
  const visible = text
    .toWellFormed()
    .replace(LINE_SEPARATORS, '\n')
    .replace(UNUSUAL_SPACES, ' ')
    .replace(INVISIBLE_EXCEPT_ESCAPE, '')
  return removeColors(visible).replaceAll(ESCAPE, '')
}

/**
 * Colors can be nested, so that removing one completes the next. Each letter is therefore compared with what
 * is left before it, which finds every level in one pass over the text.
 */
function removeColors(text: string): string {
  if (!/\[[\d;]*[a-z]/i.test(text)) return text
  const kept: string[] = []
  for (const char of text) {
    const start = /[a-z]/i.test(char) ? colorStart(kept) : -1
    if (start >= 0) kept.length = start
    else kept.push(char)
  }
  return kept.join('')
}

/** Where the color begins that a letter after `kept` would complete, or -1. */
function colorStart(kept: string[]): number {
  let bracket = kept.length - 1
  while (/^[\d;]$/.test(kept[bracket] ?? '')) bracket--
  if (kept[bracket] !== '[') return -1
  for (const escape of ESCAPES) {
    const start = bracket - escape.length
    if (start >= 0 && kept.slice(start, bracket).join('').toLowerCase() === escape) return start
  }
  return -1
}
