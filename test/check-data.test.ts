import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { RULES } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { runCheck } from '../src/scripts/check-data.ts'
import { call, cookieFor, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()
const brokenNames = async () => (await runCheck(db, () => {})).results.filter((r) => r.status === 'broken').map((r) => r.name)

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

test('the check itself runs read-only', async () => {
  const writable = { name: 'the transaction is writable', broken: sql`select 'x' as nim where current_setting('transaction_read_only') <> 'on'` }
  expect((await runCheck(db, () => {}, [writable])).results[0].status).toBe('pass')
})

// The class rule is there for classes a student kept after leaving a kelas (a kelas move that didn't take them along).
// Staff may also add a student by hand to another kelas's kelas kuliah, a retake for instance: that is allowed and not a break.
test('a kelas kuliah added by hand from outside the kelas passes; one kept after leaving the kelas is broken', async () => {
  const cookie = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const a = await makeCohort({ intakeYear: 2026, label: 'A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B' })
  const member = await makeStudent({ nim: '26FBS1001', cohortId: a.id })
  const outsider = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: a.id, semester: 1 }] } })).status).toBe(200)
  const [offering] = [...(await ownerDb.execute(sql`select id from class_offerings where cohort_id = ${a.id}`))] as { id: string }[]

  expect((await call(app, 'POST', `/api/class-offerings/${offering.id}/enrollments`, { cookie, json: { studentProfileId: outsider.profileId } })).status).toBe(201)
  expect(await brokenNames()).toEqual([])

  // A late member added by hand to their own kelas's class: a hand-add, but made as a member
  const late = await makeStudent({ nim: '26FBS1003', cohortId: a.id })
  expect((await call(app, 'POST', `/api/class-offerings/${offering.id}/enrollments`, { cookie, json: { studentProfileId: late.profileId } })).status).toBe(201)
  expect(await brokenNames()).toEqual([])

  // What a kelas move that forgot the classes would leave: both members are now in B and still hold A's class
  for (const s of [member, late]) {
    await ownerDb.execute(sql`update cohort_memberships set ended_at = now() where student_profile_id = ${s.profileId}`)
    await ownerDb.execute(sql`insert into cohort_memberships (student_profile_id, cohort_id) values (${s.profileId}, ${b.id})`)
  }
  const run = await runCheck(db, () => {})
  expect(run.results.find((r) => r.status === 'broken')).toMatchObject({ name: RULES.find((r) => r.needsActiveTerm)!.name, count: 2 })
  expect(run.results.find((r) => r.status === 'broken')!.sample.map((r) => r.nim).sort()).toEqual(['26FBS1001', '26FBS1003'])
})

test('a Sejak after today, or before 2000, and a Lulus with no day are broken', async () => {
  const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti', statusSince: tomorrow })
  expect(await brokenNames()).toEqual(['a Sejak (status or alumni) after today or before 2000'])
  await ownerDb.execute(sql`truncate student_profiles cascade`)
  await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '0202-08-01' })
  expect(await brokenNames()).toEqual(['a Sejak (status or alumni) after today or before 2000'])
  await ownerDb.execute(sql`truncate student_profiles cascade`)
  await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01', alumniStatus: 'landbase', alumniSince: tomorrow })
  expect(await brokenNames()).toContain('a Sejak (status or alumni) after today or before 2000')
  await ownerDb.execute(sql`truncate student_profiles cascade`)
  await makeStudent({ nim: '26FBS1004', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  expect(await brokenNames()).toContain('Lulus with no day')
})
