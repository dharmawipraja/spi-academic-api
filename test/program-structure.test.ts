import { expect, test } from 'vitest'
import { LEVEL_SEMESTERS, LEVELS, PROGRAM_STRUCTURE, hasTugasAkhir } from '../src/types.ts'

test('SPI structure: magang semester and tugas akhir per program', () => {
  expect(PROGRAM_STRUCTURE).toEqual({ d1: { magangSemester: 2, tugasAkhirSemester: null }, d2: { magangSemester: 4, tugasAkhirSemester: null }, d3: { magangSemester: 4, tugasAkhirSemester: 6 } })
  expect(LEVELS.filter(hasTugasAkhir)).toEqual(['d3'])
  for (const l of LEVELS) expect(PROGRAM_STRUCTURE[l].tugasAkhirSemester ?? PROGRAM_STRUCTURE[l].magangSemester).toBeLessThanOrEqual(LEVEL_SEMESTERS[l])
})
