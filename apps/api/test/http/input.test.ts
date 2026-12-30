import { NotFoundException } from '@nestjs/common'
import { expect, test } from 'vitest'
import { ApiError } from '../../src/http/api-error.js'
import { readBody, readEmail, readId, readName, readSlug, readText } from '../../src/http/input.js'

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

test('reads a name, without the spaces around it', () => {
  expect(readName(' \u00a0Zoe\u0308 O\u2019Neil \n', 'name', 80)).toBe('Zo\u00eb O\u2019Neil')
  // One character to the person who types it, but two units.
  expect(readName('😀'.repeat(80), 'name', 80)).toBe('😀'.repeat(80))
})

test.each([
  undefined,
  ['planted'],
  '',
  ' \u00a0 ',
  '\u200b\u2800',
  'x'.repeat(81),
  'planted\0',
  'planted\nname',
  'planted\u202ename',
  'planted\ud800',
])('refuses a name that is empty, too long or not plain text (%#)', (value) => {
  const error = errorOf(() => readName(value, 'name', 80))
  expect(error).toMatchObject({ error: { code: 'invalid_request', details: { field: 'name' } } })
  expect(JSON.stringify(error)).not.toContain('planted')
})

test('reads a text with tabs and line breaks, without the spaces around it', () => {
  expect(readText(' \r\n Zoe\u0308:\r\n\tpool is full\n\nraised it \n', 'body', 80)).toBe(
    'Zo\u00eb:\n\tpool is full\n\nraised it',
  )
  expect(readText('😀'.repeat(80), 'body', 80)).toBe('😀'.repeat(80))
})

test.each([
  undefined,
  ['planted'],
  '',
  ' \r\n\t ',
  '\u200b\u2800',
  'x'.repeat(81),
  'planted\0',
  'planted\rtext',
  'planted\u001b[0m',
  'planted\u202etext',
  'planted\ud800',
])('refuses a text that is empty, too long or not plain (%#)', (value) => {
  const error = errorOf(() => readText(value, 'body', 80))
  expect(error).toMatchObject({ error: { code: 'invalid_request', details: { field: 'body' } } })
  expect(JSON.stringify(error)).not.toContain('planted')
})

test('reads a slug as it is written', () => {
  for (const slug of ['a', '7-eleven', 'payment-service', 'x'.repeat(63)]) expect(readSlug(slug, 'name')).toBe(slug)
})

test.each([undefined, 7, ['planted'], '', 'Planted', 'planted name', '-planted', 'planted\n', 'x'.repeat(64)])(
  'refuses a slug that breaks the rule, and names only the field (%#)',
  (value) => {
    const error = errorOf(() => readSlug(value, 'service'))
    expect(error).toEqual({
      error: {
        code: 'invalid_request',
        // The operator command prints this with `--` in front.
        message: 'service must be 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit',
        details: { field: 'service' },
      },
    })
  },
)
