import { expect, test } from 'vitest'
import { scrub, scrubWritten } from '../../src/redaction/scrub.js'

// Everything that starts a pattern. Names also come with a value started, because that takes other paths.
const TRIGGERS = [
  'password=', 'password=a', 'token', 'cookie:', 'cookie:a', 'authorization=', 'authorization:a ', 'Bearer ',
  'Basic ', 'digest ', 'https://', 'redis://', 'eyJ', 'ghp_', '-----BEGIN PRIVATE KEY', '<password>',
  'select ', 'SELECT ', 'from ', 'update ', ' set ', 'insert into ', 'delete from ', 'merge into ',
  '\\u001b[', '--password ',
]
// What the patterns of `scrubWritten` add.
const WRITTEN_TRIGGERS = [
  '?code=', '&sig=a', '#x-signature=', '%26key%3D', '&amp;auth=', 'http://a:b', 'https%3A%2F%2Fa', '%40', '%27', 'a1b2c3d4e5f6g7h8',
  "update a set b='", "SELECT '", "= '", "''", "'a\n", '="', '="a\n', '\\u0027', "N'",
  "like'", "''a", "'cause ", '"a"', '%253a%252f%252f', '%2540', ';code=', 'a[code]=', '4111%201111+',
  'discord.com/api/webhooks/', 'grant ', 'set password for ', '%252523',
]
const CHARACTERS = [
  '"', "'", '`', '\\', '\\"', '[', ']', '{', '(', ')', '<', '>', ',', ';', ':', '=', '&', '?', '%3D', '%20', '/',
  '/*', '.', '@', '-', '_', '+', '1', 'a', ' ', '\t', '\n', '\u00a0', '\u3000', '\u2028',
]
// Some patterns are slow only when the text after the repeated part makes them fail.
const ENDINGS = ['', 'a', '"', '\n', '!']
const TRIPLES = 4000

interface Shape {
  prefix: string
  repeated: string
  ending: string
}

type Scrub = (text: string) => string

test.each<[string, Scrub, string[], string]>([
  ['scrub', scrub, TRIGGERS, ''],
  // Only its own pieces, because the first line covers what it shares with `scrub`, and the sweep takes long.
  ['scrubWritten', scrubWritten, WRITTEN_TRIGGERS, ''],
  // Quotes matter only after a statement.
  ['scrubWritten after a statement', scrubWritten, WRITTEN_TRIGGERS, 'delete from a; '],
])('%s takes linear time on every combination of hostile pieces', { timeout: 300_000 }, (_name, work, triggers, start) => {
  const slow: Shape[] = []
  for (const { prefix, ...rest } of [...pairs(triggers), ...triples(triggers)]) {
    const shape = { prefix: start + prefix, ...rest }
    if (looksSlow(work, shape) && isSlow(work, shape)) slow.push(shape)
    if (slow.length >= 25) break // enough to start with
  }
  expect(slow).toEqual([])
})

function* pairs(triggers: string[]): Generator<Shape> {
  const pieces = [...triggers, ...CHARACTERS]
  let next = 0
  for (const first of pieces) {
    for (const repeated of pieces) {
      yield { prefix: first, repeated, ending: ENDINGS[next++ % ENDINGS.length] ?? '' }
      for (const ending of ENDINGS) yield { prefix: '', repeated: first + repeated, ending }
    }
  }
}

/** A trigger and two characters, the same ones on every run. */
function* triples(triggers: string[]): Generator<Shape> {
  let seed = 1
  const pick = (pieces: string[]) => {
    seed = (seed * 48_271) % 2_147_483_647
    return pieces[seed % pieces.length] ?? ''
  }
  for (let i = 0; i < TRIPLES; i++) {
    const trigger = pick(triggers)
    const rest = pick(CHARACTERS) + pick(CHARACTERS)
    const ending = pick(ENDINGS)
    yield { prefix: trigger, repeated: rest, ending }
    yield { prefix: '', repeated: trigger + rest, ending }
  }
}

/**
 * A quick look, which may be wrong on a busy machine. The length grows in steps, because a pattern that
 * backtracks badly needs seconds for 200 characters and would never finish a long text.
 */
function looksSlow(work: Scrub, shape: Shape): boolean {
  let previous = Infinity
  for (const length of [50, 100, 400, 1500, 6000]) {
    const time = measure(work, shape, length, 1)
    if (time > 1 + length / 200) return true
    if (length === 6000 && time > 0.5 && time > previous * 6) return true
    previous = time
  }
  return false
}

/** Judges by growth, not by speed: 4 times the length takes 4 times as long when linear, 16 when quadratic. */
function isSlow(work: Scrub, shape: Shape): boolean {
  // The worst patterns never finish a long text. Linear ones need less than 2 ms here.
  for (let length = 50; length <= 3200; length *= 2) {
    if (measure(work, shape, length, 2) > 50) return true
  }
  // Every attempt must agree, because one slow moment of the machine proves nothing.
  return [1, 2, 3].every(() => measure(work, shape, 16_000, 3) > measure(work, shape, 4000, 5) * 7.5)
}

function measure(work: Scrub, { prefix, repeated, ending }: Shape, length: number, runs: number): number {
  // Only whole pieces: cutting one could change what the text means, and with it the time.
  const text = prefix + repeated.repeat(Math.ceil(length / repeated.length)) + ending
  let fastest = Infinity
  for (let run = 0; run < runs; run++) {
    const started = performance.now()
    work(text)
    fastest = Math.min(fastest, performance.now() - started)
  }
  return fastest
}
