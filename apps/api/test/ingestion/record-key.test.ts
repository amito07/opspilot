import { expect, test } from 'vitest'
import { recordKey } from '../../src/ingestion/record-key.js'

const RECORD = {
  timestamp: new Date('2027-01-01T10:00:00.123Z'),
  name: 'pool.used',
  value: 3,
  unit: null,
  attributes: { 'http.route': '/pay', 'error.type': 'x' },
}

test('is the same for the same record, whatever the order of its fields', () => {
  const { attributes, ...rest } = RECORD
  const reversed = {
    attributes: Object.fromEntries(Object.entries(attributes).reverse()),
    ...Object.fromEntries(Object.entries(rest).reverse()),
  }
  expect(Object.keys(reversed)).not.toEqual(Object.keys(RECORD))
  expect(recordKey(null, reversed)).toEqual(recordKey(null, RECORD))
  expect(recordKey(null, RECORD)).toHaveLength(32)
})

test.each([
  ['time', { timestamp: new Date('2027-01-01T10:00:00.124Z') }],
  ['name', { name: 'pool.max' }],
  ['value', { value: 4 }],
  ['kind of value', { value: '3' }],
  ['unit', { unit: 'ms' }],
  ['attribute value', { attributes: { ...RECORD.attributes, 'error.type': 'y' } }],
  ['attribute', { attributes: { 'http.route': '/pay' } }],
])('differs for another %s', (_what, change) => {
  expect(recordKey(null, { ...RECORD, ...change })).not.toEqual(recordKey(null, RECORD))
})

test('depends only on the event ID when there is one', () => {
  expect(recordKey('a', { ...RECORD, value: 4 })).toEqual(recordKey('a', RECORD))
  expect(recordKey('b', RECORD)).not.toEqual(recordKey('a', RECORD))
  expect(recordKey('a', RECORD)).not.toEqual(recordKey(null, RECORD))
})

test('an event ID cannot imitate a record', () => {
  for (const id of [JSON.stringify(RECORD), `record:${JSON.stringify(RECORD)}`]) {
    expect(recordKey(id, RECORD)).not.toEqual(recordKey(null, RECORD))
  }
})
