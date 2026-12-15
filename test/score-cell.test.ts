// A score cell of an Excel import reads like the web's score box: ASCII digits with at most one comma or point and one or
// two decimals, 0 to 100 (decision by dharmawipraja, 2026-12-11). Number() would read 0x10 as 16 and 1e1 as 10.
import { expect, test } from 'vitest'
import { SCORE_MESSAGE, ScoreCell } from '../src/modules/magang/nilai.ts'
import { defined } from '../src/lib/test-support.ts'

test.each([
  ['54,5', 54.5],
  ['54.5', 54.5],
  [' 100,00 ', 100],
  ['007', 7],
  ['0,05', 0.05],
  ['0', 0],
])('%j reads as %s', (text, score) => {
  expect(ScoreCell.parse(text)).toBe(score)
})

test.each(['0x10', '0b11', '0o7', '1e1', '+5', '-0', '5,', '5.', '.5', ',5', '1,5,5', '５', '100,01', '54,555', 'Infinity'])('%j is refused', (text) => {
  const r = ScoreCell.safeParse(text)
  expect(r.success).toBe(false)
  expect(defined(r.error?.issues[0]).message).toBe(SCORE_MESSAGE)
})
