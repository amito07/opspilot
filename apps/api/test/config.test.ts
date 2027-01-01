import { expect, test } from 'vitest'
import { loadConfig } from '../src/config.js'

const url = 'postgresql://u:p@127.0.0.1:5434/db'

test('has defaults for everything but the database', () => {
  expect(loadConfig({ DATABASE_URL: url })).toEqual({ port: 3001, databaseUrl: url, webOrigin: 'http://localhost:3000', recordsPerMinute: 6000 })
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

test.each(['https://app.example.com', 'http://127.0.0.1:3000'])('reads WEB_ORIGIN %s', (value) => {
  expect(loadConfig({ DATABASE_URL: url, WEB_ORIGIN: value }).webOrigin).toBe(value)
})

test.each([
  'app.example.com',
  'https://app.example.com/',
  'https://app.example.com/login',
  'https://app.example.com:443',
  'https://App.example.com',
  'https://user:secret@app.example.com',
  'https://a.example.com,https://b.example.com',
  'ftp://app.example.com',
  'null',
  '*',
])('rejects WEB_ORIGIN %s', (value) => {
  expect(() => loadConfig({ DATABASE_URL: url, WEB_ORIGIN: value })).toThrow(
    /^WEB_ORIGIN must be an origin, such as https:\/\/app\.example\.com$/,
  )
})
