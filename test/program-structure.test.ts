import { expect, test } from 'vitest'
import { LEVEL_SEMESTERS, LEVELS, PROGRAM_STRUCTURE, hasTugasAkhir } from '../src/types.ts'

test('SPI structure: magang semester and tugas akhir per program', () => {
  expect(PROGRAM_STRUCTURE).toEqual({
    d1: { magangSemester: 2, magangSks: 600, tugasAkhirSemester: null, tugasAkhirSks: null },
    d2: { magangSemester: 4, magangSks: 900, tugasAkhirSemester: null, tugasAkhirSks: null },
    d3: { magangSemester: 4, magangSks: 900, tugasAkhirSemester: 6, tugasAkhirSks: 4 },
  })
  expect(LEVELS.filter(hasTugasAkhir)).toEqual(['d3'])
  for (const l of LEVELS) expect(PROGRAM_STRUCTURE[l].tugasAkhirSemester ?? PROGRAM_STRUCTURE[l].magangSemester).toBeLessThanOrEqual(LEVEL_SEMESTERS[l])
})

test('SPI structure: each semester is kuliah, magang or tugas akhir', async () => {
  const { SEMESTER_KINDS, semesterKind } = await import('../src/types.ts')
  expect(SEMESTER_KINDS).toEqual({
    d1: ['kuliah', 'magang'],
    d2: ['kuliah', 'kuliah', 'magang', 'magang'],
    d3: ['kuliah', 'kuliah', 'magang', 'magang', 'kuliah', 'tugas_akhir'],
  })
  for (const l of LEVELS) {
    expect(SEMESTER_KINDS[l]).toHaveLength(LEVEL_SEMESTERS[l])
    expect(SEMESTER_KINDS[l][PROGRAM_STRUCTURE[l].magangSemester - 1]).toBe('magang')
    expect(SEMESTER_KINDS[l].lastIndexOf('magang') + 1).toBe(PROGRAM_STRUCTURE[l].magangSemester)
    expect(SEMESTER_KINDS[l].indexOf('tugas_akhir') + 1 || null).toBe(PROGRAM_STRUCTURE[l].tugasAkhirSemester)
  }
  expect(semesterKind('d2', 3)).toBe('magang')
  expect(semesterKind('d1', 3)).toBeUndefined()
})
