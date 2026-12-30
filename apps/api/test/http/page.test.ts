import { expect, test } from 'vitest'
import { ApiError } from '../../src/http/api-error.js'
import { readPage, toPage } from '../../src/http/page.js'

const ID = '019b0000-0000-7000-8000-000000000000'

function errorOf(query: Record<string, unknown>): unknown {
  try {
    readPage(query)
  } catch (error) {
    if (error instanceof ApiError) return { status: error.getStatus(), body: error.getResponse() }
    throw error
  }
  throw new Error('Nothing was refused')
}

test('reads the limit and the cursor, which are both optional', () => {
  expect(readPage({})).toEqual({ limit: 50, cursor: null })
  expect(readPage({ limit: '1' })).toEqual({ limit: 1, cursor: null })
  expect(readPage({ limit: '100', cursor: ID })).toEqual({ limit: 100, cursor: ID })
})

test.each<[field: string, value: unknown]>([
  ...['0', '101', '1.5', '', 'x', '-1', '1e1', ' 5', ['5', '6'], { planted: '5' }].map(
    (value): [string, unknown] => ['limit', value],
  ),
  ...['', 'planted', `${ID}0`, [ID, ID]].map((value): [string, unknown] => ['cursor', value]),
])('refuses a wrong %s (%j), and names only the field', (field, value) => {
  const error = errorOf({ [field]: value })
  expect(error).toMatchObject({ status: 400, body: { error: { code: 'invalid_request', details: { field } } } })
  expect(JSON.stringify(error)).not.toContain('planted')
})

test('cuts the extra row off, and continues after the last one that is left', () => {
  const rows = [{ id: 'c' }, { id: 'b' }, { id: 'a' }]
  expect(toPage(rows, 2)).toEqual({ items: [{ id: 'c' }, { id: 'b' }], nextCursor: 'b' })
  expect(toPage(rows, 3)).toEqual({ items: rows, nextCursor: null })
  expect(toPage([], 2)).toEqual({ items: [], nextCursor: null })
})
