import { expect, test } from 'vitest'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

test('firstRow gives the first row, and throws on none instead of handing back undefined', () => {
  expect(firstRow([{ id: 'a' }, { id: 'b' }])).toEqual({ id: 'a' })
  // A row whose value is null is still a row
  expect(firstRow([null])).toBeNull()
  expect(() => firstRow([])).toThrow('Expected a row, got none')
  expect(() => firstRow([], 'kelas')).toThrow('Expected a kelas, got none')
})

test('defined passes a value through, null and 0 included, and throws only on undefined', () => {
  expect(defined(0)).toBe(0)
  expect(defined(null)).toBeNull()
  expect(() => defined([1][1], 'second item')).toThrow('Expected second item to be defined')
})
