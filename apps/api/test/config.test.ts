import { expect, test } from 'vitest'
import { loadConfig } from '../src/config.js'

const url = 'postgresql://u:p@127.0.0.1:5434/db'

test('uses port 3001 by default', () => {
  expect(loadConfig({ DATABASE_URL: url })).toEqual({ port: 3001, databaseUrl: url })
})

test('reads API_PORT', () => {
  expect(loadConfig({ DATABASE_URL: url, API_PORT: '4000' }).port).toBe(4000)
})

test.each([undefined, '', '   '])('rejects a missing DATABASE_URL (%j)', (value) => {
  expect(() => loadConfig({ DATABASE_URL: value })).toThrow('DATABASE_URL is required')
})

test.each(['abc', '0', '70000'])('rejects API_PORT %s', (value) => {
  expect(() => loadConfig({ DATABASE_URL: url, API_PORT: value })).toThrow('API_PORT must be 1-65535')
})
