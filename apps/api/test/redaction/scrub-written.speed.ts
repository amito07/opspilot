import { expect, test } from 'vitest'
import { scrubWritten } from '../../src/redaction/scrub.js'
import { fastestRun } from './fastest-run.js'

test.each([
  ['', '?code='],
  ['?code=', '\\'],
  ['https://a?', ')'],
  ['https://a?code=', ')'],
  ['', 'http://?'],
  ['', '%3A%2F%2Fa'],
  ['', '&a-signature'],
  ['a/', 'a1b2c3d4e5f6g7h8'],
  ['a/', 'a1b2c3d4e5f6g7 '],
  ['delete from a; ', "'a\n"],
  ['delete from a; ', "''\n"],
  ['delete from a; ', '="a\n'],
  ['delete from a; ', ' "'],
  ['delete from a; ', '\\'],
  ['delete from a; ', "'\\"],
  ['delete from a; ', '%27a\n'],
  ['delete from a; =', ' '],
  ['delete from a; ', "''a"],
  ['delete from a; ', "''a\n"],
  ['delete from a; ', "like'"],
  ['delete from a; ', "'cause "],
  ['delete from a; ', '"a'],
  ['delete from a; ', '`'],
  ["'delete from a; ", "a' "],
  ["'delete from a; ", "=' "],
  ['', "'select a from b' "],
  ['https://a?', '%25'],
  ['https://a?', '%3A//'],
  ['https://a?', '[code'],
  ['https://a?', ';'],
  ['https://a?', '4111%20'],
  ['', 'hooks.slack.com/services/'],
  ['', "'select 1 from e' "],
  ['', "select 1 from e ''''' "],
  ['', 'grant '],
  ['', 'set password for '],
  ['', 'https%253A%252F%252Fa'],
  ['', 'https://a:$'],
])('stays fast on %j followed by many %j', (start, piece) => {
  // The longest comment, all in characters that count as two. The labels make some of these texts six times longer.
  const text = (start + piece.repeat(8000)).slice(0, 8000)
  // Judged by the fastest run, as in scrub.speed.ts. But a request has one such text and not many, so each may take
  // longer than there. hostile-input.speed.ts checks that the time grows with the length only.
  expect(fastestRun(() => scrubWritten(text))).toBeLessThan(50)
})
