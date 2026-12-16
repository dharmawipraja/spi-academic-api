import { expect, test } from 'vitest'
import { capitalize, nameKey } from '../src/lib/text.ts'

test('capitalize raises the first letter only', () => {
  expect(capitalize('ujian')).toBe('Ujian')
  expect(capitalize('')).toBe('')
})

test('nameKey matches a name whatever its casing and spacing', () => {
  expect(nameKey('  Bu   Sari\tDewi ')).toBe('bu sari dewi')
  expect(nameKey('BU SARI DEWI')).toBe(nameKey('bu sari dewi'))
})
