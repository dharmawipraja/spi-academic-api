// The practice copy empties its database on every reset, so the reset must never reach another one
import { expect, test } from 'vitest'
import { assertPracticeDatabase } from '../src/scripts/latihan.ts'

test('the practice reset only ever empties a *_latihan database', () => {
  expect(() => assertPracticeDatabase('academic_dev')).toThrow('Only a *_latihan database is reset, not academic_dev')
  expect(() => assertPracticeDatabase('academic_latihan_old')).toThrow()
  expect(() => assertPracticeDatabase('academic_latihan')).not.toThrow()
})
