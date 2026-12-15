import { expect, test } from 'vitest'
import { dayParts, witaDate, witaDayStart, witaNextDayStart, witaTime } from '../src/lib/time.ts'

test('a WITA day runs from 16:00 UTC the day before to 15:59:59.999 UTC', () => {
  expect(witaDate(new Date('2026-12-10T15:59:59.999Z'))).toBe('2026-12-10')
  expect(witaDate(new Date('2026-12-10T16:00:00.000Z'))).toBe('2026-12-11')
  expect(witaTime(new Date('2026-12-10T16:00:00.000Z'))).toBe('00:00')
  expect(witaDayStart('2026-12-11').toISOString()).toBe('2026-12-10T16:00:00.000Z')
  expect(witaNextDayStart('2026-12-31').toISOString()).toBe('2026-12-31T16:00:00.000Z')
})

test('dayParts reads a YYYY-MM-DD day as year, month 1 to 12 and day', () => {
  expect(dayParts('2026-12-16')).toEqual([2026, 12, 16])
  expect(dayParts('2027-01-05')).toEqual([2027, 1, 5])
})
