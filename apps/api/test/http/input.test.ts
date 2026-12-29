import { NotFoundException } from '@nestjs/common'
import { expect, test } from 'vitest'
import { ApiError } from '../../src/http/api-error.js'
import { readBody, readEmail, readId } from '../../src/http/input.js'

function errorOf(read: () => unknown): unknown {
  try {
    read()
  } catch (error) {
    if (error instanceof ApiError) return error.getResponse()
    throw error
  }
  throw new Error('Nothing was refused')
}

test.each([undefined, null, 'planted', ['planted'], { email: 'a@b', planted: 'planted' }])(
  'refuses a body that is not an object with only the known fields (%#)',
  (body) => {
    const error = errorOf(() => readBody(body, ['email']))
    expect(error).toMatchObject({ error: { code: 'invalid_request' } })
    expect(JSON.stringify(error)).not.toContain('planted')
  },
)

test('finds no fields that the body only inherits', () => {
  expect(readBody({}, ['constructor']).constructor).toBeUndefined()
})

test('reads an email, without the spaces around it', () => {
  expect(readEmail(' \tAda.Lovelace+ops@Example.com\r\n')).toBe('Ada.Lovelace+ops@Example.com')
  expect(readEmail('zoë@例え.jp')).toBe('zoë@例え.jp')
  // The same letter, typed as one character or as two.
  expect(readEmail('zoe\u0308@example.com')).toBe('zo\u00eb@example.com')
})

test.each([
  ['a missing value', undefined],
  ['a list', ['ada@example.com']],
  ['no @', 'planted'],
  ['two @', 'planted@a@example.com'],
  ['nothing before the @', '@example.com'],
  ['nothing after the @', 'planted@'],
  ['255 characters', `planted@${'x'.repeat(247)}`],
  ['a space inside', 'planted one@example.com'],
  ['a no-break space at the end', 'planted@example.com\u00a0'],
  ['a zero-width space', 'planted\u200b@example.com'],
  ['a zero-width joiner', 'planted\u200d@example.com'],
  ['a byte order mark at the end', 'planted@example.com\ufeff'],
  ['a soft hyphen', 'plan\u00adted@example.com'],
  ['a text direction mark', 'planted\u202e@example.com'],
  ['a variation selector', 'planted\ufe0f@example.com'],
  ['a combining grapheme joiner', 'planted\u034f@example.com'],
  ['a Hangul filler', 'planted\u3164@example.com'],
  ['a blank Braille pattern', 'planted\u2800@example.com'],
  ['a tag character', 'planted\u{e0041}@example.com'],
  ['a NUL', 'planted\0@example.com'],
  ['half a surrogate pair', 'planted\ud800@example.com'],
])('refuses an email with %s, and names only the field', (_, value) => {
  const error = errorOf(() => readEmail(value))
  expect(error).toMatchObject({ error: { code: 'invalid_request', details: { field: 'email' } } })
  expect(JSON.stringify(error)).not.toContain('plan')
})

test('answers an ID that cannot exist as not found, and one that is no text as invalid', () => {
  const id = '019b0000-0000-7000-8000-000000000000'
  expect(readId(id, 'memberId')).toBe(id)
  expect(() => readId(`${id}0`, 'memberId')).toThrow(NotFoundException)
  expect(errorOf(() => readId(undefined, 'memberId'))).toMatchObject({ error: { details: { field: 'memberId' } } })
})
