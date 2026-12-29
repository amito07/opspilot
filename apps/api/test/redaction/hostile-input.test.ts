import { expect, test } from 'vitest'
import { scrub } from '../../src/redaction/scrub.js'

// Everything that starts a pattern. Names also come with a value started, because that takes other paths.
const TRIGGERS = [
  'password=', 'password=a', 'token', 'cookie:', 'cookie:a', 'authorization=', 'authorization:a ', 'Bearer ',
  'Basic ', 'digest ', 'https://', 'redis://', 'eyJ', 'ghp_', '-----BEGIN PRIVATE KEY', '<password>',
  'select ', 'SELECT ', 'from ', 'update ', ' set ', 'insert into ', 'delete from ', 'merge into ',
  '\\u001b[', '--password ',
]
const CHARACTERS = [
  '"', "'", '`', '\\', '\\"', '[', ']', '{', '(', ')', '<', '>', ',', ';', ':', '=', '&', '?', '%3D', '%20', '/',
  '/*', '.', '@', '-', '_', '+', '1', 'a', ' ', '\t', '\n', '\u00a0', '\u3000', '\u2028',
]
const PIECES = [...TRIGGERS, ...CHARACTERS]
// Some patterns are slow only when the text after the repeated part makes them fail.
const ENDINGS = ['', 'a', '"', '\n', '!']
const TRIPLES = 4000

interface Shape {
  prefix: string
  repeated: string
  ending: string
}

test('takes linear time on every combination of hostile pieces', { timeout: 300_000 }, () => {
  const slow: Shape[] = []
  for (const shape of [...pairs(), ...triples()]) {
    if (looksSlow(shape) && isSlow(shape)) slow.push(shape)
    if (slow.length >= 25) break // enough to start with
  }
  expect(slow).toEqual([])
})

function* pairs(): Generator<Shape> {
  let next = 0
  for (const first of PIECES) {
    for (const repeated of PIECES) {
      yield { prefix: first, repeated, ending: ENDINGS[next++ % ENDINGS.length] ?? '' }
      for (const ending of ENDINGS) yield { prefix: '', repeated: first + repeated, ending }
    }
  }
}

/** A trigger and two characters, the same ones on every run. */
function* triples(): Generator<Shape> {
  let seed = 1
  const pick = (pieces: string[]) => {
    seed = (seed * 48_271) % 2_147_483_647
    return pieces[seed % pieces.length] ?? ''
  }
  for (let i = 0; i < TRIPLES; i++) {
    const trigger = pick(TRIGGERS)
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
function looksSlow(shape: Shape): boolean {
  let previous = Infinity
  for (const length of [50, 100, 400, 1500, 6000]) {
    const time = measure(shape, length, 1)
    if (time > 1 + length / 200) return true
    if (length === 6000 && time > 0.5 && time > previous * 6) return true
    previous = time
  }
  return false
}

/** Judges by growth, not by speed: 4 times the length takes 4 times as long when linear, 16 when quadratic. */
function isSlow(shape: Shape): boolean {
  // The worst patterns never finish a long text. Linear ones need less than 2 ms here.
  for (let length = 50; length <= 3200; length *= 2) {
    if (measure(shape, length, 2) > 50) return true
  }
  // Every attempt must agree, because one slow moment of the machine proves nothing.
  return [1, 2, 3].every(() => measure(shape, 16_000, 3) > measure(shape, 4000, 5) * 7.5)
}

function measure({ prefix, repeated, ending }: Shape, length: number, runs: number): number {
  // Only whole pieces: cutting one could change what the text means, and with it the time.
  const text = prefix + repeated.repeat(Math.ceil(length / repeated.length)) + ending
  let fastest = Infinity
  for (let run = 0; run < runs; run++) {
    const started = performance.now()
    scrub(text)
    fastest = Math.min(fastest, performance.now() - started)
  }
  return fastest
}
