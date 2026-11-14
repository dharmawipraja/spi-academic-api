import { expect, test, vi } from 'vitest'
import { db } from '../src/db/client.ts'
import { RULES } from '../src/db/invariants.ts'
import { runCheck } from '../src/scripts/check-data.ts'
import { makeStudent, makeTerm } from './helpers.ts'

// The check runs as the app role, as in the API container, so this also shows that role can read every table it needs
test('on clean data every rule passes, and the class rule is skipped, not passed, while no semester is active', async () => {
  const report = vi.fn()
  const { exitCode, results } = await runCheck(db, report)
  expect(exitCode).toBe(0)
  expect(report).not.toHaveBeenCalled()
  expect(results).toHaveLength(RULES.length)
  expect(results.filter((r) => r.status !== 'pass').map((r) => [r.name, r.status])).toEqual([[RULES.find((r) => r.needsActiveTerm)!.name, 'skipped']])
  await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  expect((await runCheck(db, report)).results.every((r) => r.status === 'pass')).toBe(true)
})

test('a broken rule fails the run and is reported by name and count, without the student', async () => {
  // Lulus with no wisuda record: only a laporan upload makes a student Lulus, and it makes the record too
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01' })
  const report = vi.fn()
  const { exitCode, results } = await runCheck(db, report)
  expect(exitCode).toBe(1)
  expect(results.find((r) => r.status === 'broken')).toMatchObject({ count: 1, sample: [{ nim: '24FBS1001' }] })
  expect(report).toHaveBeenCalledOnce()
  expect(report.mock.calls[0][0]).toContain('Lulus without a wisuda record')
  expect(report.mock.calls[0][0]).toContain('(1)')
  expect(report.mock.calls[0][0]).not.toContain('24FBS1001')
})
