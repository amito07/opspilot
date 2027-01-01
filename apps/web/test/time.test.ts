import { afterEach, expect, test } from 'vitest'
import { formatUtc, fromUtcInput, toUtcInput, windowProblem } from '@/lib/time'

const zone = process.env.TZ

afterEach(() => {
  process.env.TZ = zone
})

test.each(['Asia/Kolkata', 'America/New_York', 'UTC'])('reads and writes UTC on a computer in %s', (name) => {
  process.env.TZ = name
  expect(new Date('2027-01-01T10:00Z').getHours()).toBe({ 'Asia/Kolkata': 15, 'America/New_York': 5, UTC: 10 }[name])
  expect(fromUtcInput('2027-01-01T10:00')).toBe('2027-01-01T10:00:00.000Z')
  expect(toUtcInput(new Date('2027-01-01T10:04:59.999Z'))).toBe('2027-01-01T10:04')
  expect(formatUtc('2027-01-01T10:04:59.999Z')).toBe('2027-01-01 10:04 UTC')
})

test('gives nothing for a time that does not exist', () => {
  for (const text of ['', 'yesterday', '2027-02-30T10:00', '2027-01-01T25:00', '2027-01-01']) {
    expect(fromUtcInput(text), text).toBeNull()
  }
})

test('knows which windows the API refuses', () => {
  const now = new Date('2027-01-01T12:00:30Z')
  const check = (from: string, to: string) => windowProblem(`2027-01-01T${from}`, `2027-01-01T${to}`, now)
  expect(check('05:00', '11:00')).toBeNull()
  expect(check('05:00', '11:01')).toMatchObject({ field: 'to', message: expect.stringContaining('6 hours') as string })
  expect(check('11:00', '12:01')).toBeNull()
  expect(check('11:00', '12:02')).toMatchObject({ field: 'to', message: expect.stringContaining('future') as string })
  expect(check('11:00', '11:00')).toMatchObject({ field: 'to', message: expect.stringContaining('after') as string })
  expect(windowProblem('', '2027-01-01T11:00', now)).toMatchObject({ field: 'from' })
  expect(windowProblem('2027-01-01T11:00', '', now)).toMatchObject({ field: 'to' })
})
