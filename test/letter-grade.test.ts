// Letters, K.N and IPK (spec 2026-12-06-template-spi §2): the letter comes from the nilai rounded half-up to 1 decimal
import { expect, test } from 'vitest'
import { letterGrade } from '../src/modules/students/letter-grade.ts'
import { totals } from '../src/modules/students/transkrip.ts'

test.each([
  [91, 91, 'A', 4],
  [90.96, 91, 'A', 4],
  [90.94, 90.9, 'A-', 3.75],
  [88, 88, 'A-', 3.75],
  [87.95, 88, 'A-', 3.75],
  [85, 85, 'B+', 3.5],
  [84.9, 84.9, 'B', 3],
  [80, 80, 'B', 3],
  [79.99, 80, 'B', 3],
  [79.94, 79.9, 'B-', 2.75],
])('%s is %s, %s', (n, angka, letter, points) => {
  expect(letterGrade(n)).toEqual({ angka, letter, points })
})

test('the SPI sample sums to 942 kredit, 3514.5 K.N, IPK 3.73', () => {
  const kuliah = [88.2, 78.2, 81.2, 89.9, 92, 80.8, 92, 78.5, 88.2, 78.2, 79, 78.2, 80, 92, 81.3, 81.3, 92, 75.6, 80.6]
  const pairs: [number, number][] = [...kuliah.map((n): [number, number] => [n, 2]), [90.2, 900], [93.7, 4]]
  const rows = pairs.map(([n, kredit]) => ({ kredit, kn: kredit * letterGrade(n).points }))
  expect(totals(rows)).toEqual({ totalKredit: 942, totalKn: 3514.5, ipk: 3.73 })
  expect(totals([])).toEqual({ totalKredit: 0, totalKn: 0, ipk: null })
})
