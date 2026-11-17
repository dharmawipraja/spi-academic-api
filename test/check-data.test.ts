import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { RULES, checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { runCheck } from '../src/scripts/check-data.ts'
import { call, cookieFor, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb } from './helpers.ts'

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

// Every magang rule against a row that breaks it, written as the owner past the API (and within the table checks): a
// rule only ever seen passing could be wrong. One bad row can break several rules, so each is checked on its own.
const ONGOING = 'Training without exactly one ongoing magang, or an ongoing magang on a profile that is not Training'
const SEJAK = 'a Training profile whose Sejak isn\'t its magang\'s Mulai'
const PEMBIMBING = 'Training under a pembimbing who is not an active dosen'
const ENDED_BY_LAPORAN = 'a wisuda record whose ended magang is another profile\'s, or not ended as Selesai'
const SAME_PLACE = 'two consecutive places of one magang at the same Tempat OJT'
// Every magang and pembimbing rule, by name: each needs a broken case below
const MAGANG_RULES = [
  ONGOING, SEJAK, PEMBIMBING, ENDED_BY_LAPORAN, SAME_PLACE,
  'a magang without exactly one first place',
  'a magang place after the first that starts on or before its magang\'s Mulai',
  'a magang place that starts after its magang\'s ended_on',
  'a magang or place date after today',
]
// `otherId` is a second student, In house with no magang, for the rules that reach across profiles
const MAGANG_BREAKS: [string, string, (m: { profileId: string; magangId: string; otherId: string }) => ReturnType<typeof sql>][] = [
  ['Training whose magang ended', ONGOING, (m) => sql`update magang set ended_on = '2026-10-01', ended_as = 'selesai' where id = ${m.magangId}`],
  ['an ongoing magang on an In house profile', ONGOING, (m) => sql`update student_profiles set study_status = 'in_house' where id = ${m.profileId}`],
  ['a magang with no first place', 'a magang without exactly one first place', (m) => sql`delete from magang_places where magang_id = ${m.magangId}`],
  ['a later place on Mulai', 'a magang place after the first that starts on or before its magang\'s Mulai',
    (m) => sql`insert into magang_places (magang_id, partner_id, since) select magang_id, partner_id, '2026-09-01' from magang_places where magang_id = ${m.magangId}`],
  ['a place after the magang ended', 'a magang place that starts after its magang\'s ended_on', (m) => sql`with ended as (update magang set ended_on = '2026-10-01', ended_as = 'selesai' where id = ${m.magangId})
    insert into magang_places (magang_id, partner_id, since) select magang_id, partner_id, '2026-10-05' from magang_places where magang_id = ${m.magangId}`],
  ['a Mulai after today', 'a magang or place date after today', (m) => sql`update magang set started_on = (now() at time zone 'Asia/Makassar')::date + 1 where id = ${m.magangId}`],
  ['a Training Sejak that is not its Mulai', SEJAK, (m) => sql`update student_profiles set status_since = '2026-09-02' where id = ${m.profileId}`],
  ['a Training Sejak with an unknown Mulai', SEJAK, (m) => sql`update magang set started_on = null where id = ${m.magangId}`],
  ['a wisuda record naming a magang still ongoing', ENDED_BY_LAPORAN,
    (m) => sql`insert into graduation_candidates (student_profile_id, laporan_drive_id, laporan_name, laporan_uploaded_at, magang_ended_id) values (${m.profileId}, 'x', 'x.pdf', now(), ${m.magangId})`],
  ['a wisuda record naming another profile\'s Selesai magang', ENDED_BY_LAPORAN, (m) => sql`with ended as (update magang set ended_on = '2026-10-01', ended_as = 'selesai' where id = ${m.magangId})
    insert into graduation_candidates (student_profile_id, laporan_drive_id, laporan_name, laporan_uploaded_at, magang_ended_id) values (${m.otherId}, 'x', 'x.pdf', now(), ${m.magangId})`],
  ['the ongoing magang\'s pembimbing switched off', PEMBIMBING, (m) => sql`update users set is_active = false where id = (select supervisor_id from magang where id = ${m.magangId})`],
  ['the ongoing magang\'s pembimbing no longer a dosen', PEMBIMBING, (m) => sql`delete from user_roles where role = 'dosen' and user_id = (select supervisor_id from magang where id = ${m.magangId})`],
  ['a move to the place the student was at', SAME_PLACE,
    (m) => sql`insert into magang_places (magang_id, partner_id, since) select magang_id, partner_id, '2026-10-01' from magang_places where magang_id = ${m.magangId}`],
]

test.each(MAGANG_BREAKS)('broken: %s', async (_, name, breakIt) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const other = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const [m] = [...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[]
  expect((await checkData(ownerDb, rule))[0].status).toBe('pass')
  await ownerDb.execute(breakIt({ profileId: s.profileId, magangId: m.id, otherId: other.profileId }))
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'broken', count: 1 })
})

test('a Training profile with no known Sejak and a magang with no known Mulai agree', async () => {
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect(await brokenNames()).toEqual([])
})

test('every magang rule has a broken case above', () => {
  expect(MAGANG_RULES.filter((name) => !RULES.some((r) => r.name === name))).toEqual([])
  expect([...new Set(MAGANG_BREAKS.map(([, name]) => name))].sort()).toEqual([...MAGANG_RULES].sort())
})
