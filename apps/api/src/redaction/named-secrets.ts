import { findValue } from './secret-value.js'

const KEY_KIND = 'api|access|private|secret|account|encryption|signing|master|service|shared|auth'
const NAME = [
  `(?:${KEY_KIND})[ _-]?key`,
  'pass(?:word|wd|phrase|code)',
  'pwd',
  'secret',
  'token',
  'credential',
  'jwt',
  '(?:j|php)?sess(?:ion)?[_-]?id',
  '(?<![a-z])(?:db_?)?pass(?![a-z])',
  // smtpPass, but not bypass
  '(?-i:(?<=[a-z0-9])Pass(?![a-z]))',
  '(?<![a-z])(?:otp|cvv2?|cvc|ssn|pin)(?![a-z])',
].join('|')

// Between a name and its value: `password=`, `"password": "`, `user[password]=`, `password%3D`, `:password=>`.
const CLOSERS = String.raw`(?:\\*["'\x60\])]|%22|%27|%5d){0,3}`
const ASSIGN = String.raw`${CLOSERS}[ \t]*(?:=>|->|:=|={1,3}|:|%3d|%3a)[ \t]*`
// Our own replacements contain names too: `[redacted:token]`.
const NOT_REPLACED = String.raw`(?<!\[redacted:[a-z-]{0,20})`
const NEXT_ASSIGN = new RegExp(ASSIGN, 'iy')
const LIST_ITEM = String.raw`["'],\s*(?=["'])`

const AUTHORIZATION = new RegExp(
  String.raw`${NOT_REPLACED}(authorization|(?:set-)?cookie)(${ASSIGN}|${LIST_ITEM})`,
  'gi',
)
// What leads to the value is optional. A name without a value is then still matched to its end, so that the
// names inside "tokentokentoken" are not each tried again.
const REST = String.raw`(?:[\w.]|-(?!>))*`
const NAMED = new RegExp(
  // The second part is for a two-word name that starts inside the word: "token-signing key".
  String.raw`((?:${NAME})${NOT_REPLACED}${REST}(?:(?<=${KEY_KIND}) key${REST})*)(` +
    [
      ASSIGN,
      // --password hunter2
      String.raw`(?=[ \t])(?<=(?<![\w-])--[\w-]*)[ \t]+(?=[^\s-])`,
      // password 'hunter2'. Not for tokens and secrets: "unexpected token '<'", 'secret "payments-db" not found'.
      String.raw`(?<=pass(?:word|wd|phrase))[ \t]+(?:(?:is|was)[ \t]+)?(?=["'])`,
      // ['X-Api-Key', 'abc']
      String.raw`(?<=["']x-[\w-]*)${LIST_ITEM}`,
    ].join('|') +
    ')?',
  'gi',
)
// <password>hunter2</password>
const XML = /<([\w.:-]+)((?:\s[^<>]*)?>(?:<!\[CDATA\[)?)[^<]+(?=<\/|$)/g
const XML_NAME = new RegExp(NAME, 'i')

// `Bearer x` without a header name. The words are those that follow in plain sentences and in challenges.
const BEARER =
  /(?<![a-z])(bearer(?:[ \t]|%20|\+)+)(?!(?:tokens?|auth\w{0,20}|scheme|realm|header|credentials?|format|error|scope|is|was|not|or|and|in|for|from|missing|invalid|expired|required)(?![\w.~+/-]))[\w.~/=-][\w.~+/=-]*/gi
const BASIC = /(?<![A-Za-z])([Bb]asic(?:[ \t]|%20|\+)+)(?![A-Z]?[a-z]+(?![\w~+/=]))[\w~/=-][\w~+/=-]*/g

export function redactAuthorization(text: string): string {
  return redactValues(text, AUTHORIZATION, '[redacted:authorization]')
    .replace(BEARER, '$1[redacted:authorization]')
    .replace(BASIC, '$1[redacted:authorization]')
}

export function redactNamedSecrets(text: string): string {
  const withoutElements = text.replace(XML, (element, name: string, end: string) =>
    XML_NAME.test(name) && !HARMLESS_NAME.test(name) ? `<${name}${end}[redacted:secret]` : element,
  )
  return redactValues(withoutElements, NAMED, '[redacted:secret]')
}

// `token_type=bearer` and `password_length=4` help an investigation and hold no secret.
const HARMLESS_NAME =
  /[a-z](?:s?[_.-]?(?:count|type|length|limit|usage|used|expiry|expires(?:_?(?:in|at))?|expired|ttl|age|status|state|name|policy|url|uri|endpoint|error|attempts|bucket|manager|required|valid|version|provider)|izer|less|(?<=secret)ary)$/i
const HARMLESS_VALUE =
  /\\*["'`]?(?:null|undefined|true|false|none|empty|missing|invalid|expired|required)\\*["'`]?(?=[\s,;)}\]&]|$)/iy
const COUNT = /\d{1,9}(?![\w.-])/y

function redactValues(text: string, names: RegExp, replacement: string): string {
  let result = ''
  let copiedTo = 0
  names.lastIndex = 0
  for (let match = names.exec(text); match; match = names.exec(text)) {
    const start = names.lastIndex
    const name = match[1] ?? ''
    if (match[2] === undefined) continue
    if (HARMLESS_NAME.test(name) || startsWith(HARMLESS_VALUE, text, start)) continue
    if (/tokens$/i.test(name) && startsWith(COUNT, text, start)) continue
    const value = findValue(text, start, name)
    if (value.end === value.start) continue
    // After a space, as in `--verify-token password: x`, the next word can be a name with a value of its own.
    while (match[2].trim() === '' && startsWith(NEXT_ASSIGN, text, value.end)) {
      value.end = findValue(text, NEXT_ASSIGN.lastIndex, '').end
    }
    result += text.slice(copiedTo, value.start) + replacement
    copiedTo = names.lastIndex = value.end
  }
  return result + text.slice(copiedTo)
}

function startsWith(pattern: RegExp, text: string, index: number): boolean {
  pattern.lastIndex = index
  return pattern.test(text)
}
