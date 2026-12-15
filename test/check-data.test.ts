import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { RULES, checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { runCheck } from '../src/scripts/check-data.ts'
import { call, cookieFor, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, setStatus, graduateWithNilai, tookCourse } from './helpers.ts'
import { gradeAll, makeCandidate, makeRound, passTugasAkhir } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const brokenNames = async () => (await runCheck(db, () => {})).results.filter((r) => r.status === 'broken').map((r) => r.name)

// The check runs as the app role, as in the API container, so this also shows that role can read every table it needs
test('on clean data every rule passes, and the class rule is skipped, not passed, while no semester is active', async () => {
  const report = vi.fn()
  const { exitCode, results } = await runCheck(db, report)
  expect(exitCode).toBe(0)
  expect(report).not.toHaveBeenCalled()
  expect(results).toHaveLength(RULES.length)
  expect(results.filter((r) => r.status !== 'pass').map((r) => [r.name, r.status])).toEqual(RULES.filter((r) => r.needsActiveTerm).map((r) => [r.name, 'skipped']))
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
  expect(defined(report.mock.calls[0])[0]).toContain('Lulus without a wisuda record')
  expect(defined(report.mock.calls[0])[0]).toContain('(1)')
  expect(defined(report.mock.calls[0])[0]).not.toContain('24FBS1001')
})

test('the check itself runs read-only', async () => {
  const writable = { name: 'the transaction is writable', broken: sql`select 'x' as nim where current_setting('transaction_read_only') <> 'on'` }
  expect(defined((await runCheck(db, () => {}, [writable])).results[0]).status).toBe('pass')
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
  const outsider = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd2' })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: a.id, semester: 1 }] } })).status).toBe(200)
  const offering = firstRow([...(await ownerDb.execute(sql`select id from class_offerings where cohort_id = ${a.id}`))] as { id: string }[])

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

const PERIOD_ORDER = 'a period that starts before the one before it, after today, or with no day after the first'

test('a period after today, before the one before it, or with no day after the first is broken; before 2000 the table refuses', async () => {
  const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti', statusSince: tomorrow })
  expect(await brokenNames()).toEqual([PERIOD_ORDER])
  await ownerDb.execute(sql`truncate student_profiles cascade`)
  await expect(makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '0202-08-01' })).rejects.toMatchObject({ cause: { constraint_name: 'status_periods_started_floor' } })
  await ownerDb.execute(sql`truncate student_profiles cascade`)
  const s = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  await ownerDb.execute(sql`update status_periods set current = false where student_profile_id = ${s.profileId}`)
  await ownerDb.execute(sql`insert into status_periods (student_profile_id, student_id, seq, status, reason, started_on, current) values (${s.profileId}, ${s.studentId}, 2, 'cuti', 'Sakit', '2026-02-01', true)`)
  expect(await brokenNames()).toEqual([PERIOD_ORDER])
  await ownerDb.execute(sql`update status_periods set started_on = null where student_profile_id = ${s.profileId} and seq = 2`)
  expect(await brokenNames()).toEqual([PERIOD_ORDER])
  // Only the first period may have no day, and only an entry the import made
  await ownerDb.execute(sql`update status_periods set started_on = case seq when 1 then null else '2026-04-01'::date end where student_profile_id = ${s.profileId}`)
  expect(await brokenNames()).toEqual(['an undated first status period on an entry the import did not make'])
  await ownerDb.execute(sql`update student_profiles set from_import = true where id = ${s.profileId}`)
  expect(await brokenNames()).toEqual([])
})

test('an entry with no current period or a current period that is not the latest is broken; a period of another student is refused', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  const other = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  await ownerDb.execute(sql`update status_periods set current = false where student_profile_id = ${s.profileId}`)
  expect(await brokenNames()).toEqual(['an entry without exactly one current period'])
  await ownerDb.execute(sql`update status_periods set current = true where student_profile_id = ${s.profileId}`)
  await ownerDb.execute(sql`insert into status_periods (student_profile_id, student_id, seq, status, reason, started_on, current) values (${s.profileId}, ${s.studentId}, 2, 'cuti', 'Sakit', '2026-04-01', false)`)
  expect(await brokenNames()).toEqual(['a current period that is not its entry\'s latest'])
  await ownerDb.execute(sql`delete from status_periods where student_profile_id = ${s.profileId} and seq = 2`)
  // The copied student id must be the entry's own: the database holds it (status_periods_entry_fk)
  await expect(ownerDb.execute(sql`update status_periods set student_id = ${other.studentId} where student_profile_id = ${s.profileId}`))
    .rejects.toMatchObject({ cause: { code: '23503', constraint_name: 'status_periods_entry_fk' } })
  expect(await brokenNames()).toEqual([])
})

test('an alumni Sejak after today is broken', async () => {
  const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
  await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01', alumniStatus: 'landbase', alumniSince: tomorrow })
  expect(await brokenNames()).toContain('an alumni Sejak after today')
})

test('the table refuses an alumni Sejak before 2000', async () => {
  await expect(makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01', alumniStatus: 'alumni', alumniSince: '0202-08-01' }))
    .rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_alumni_since_floor' } })
})

const LULUS_UJIAN = 'Lulus through Luluskan whose latest magang lacks a passed nilai ujian laporan magang'
const LULUS_TA = 'Lulus through Luluskan on a D3 entry without a passed nilai tugas akhir'
// Every wisuda rule against facts that break it, written past the API (spec 2026-11-18 §9). 'a student with more than one
// entry in an open gelombang' has none: one open gelombang and the entry's primary key already hold it.
const WISUDA_BREAKS: [string, string, () => Promise<void>][] = [
  ['an outcome in the open gelombang', 'an outcome on an entry of an open gelombang, or none on one of a closed gelombang', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, roundId: (await makeRound()).id, outcome: 'hadir' })
  }],
  ['no outcome in a closed gelombang', 'an outcome on an entry of an open gelombang, or none on one of a closed gelombang', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
    await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ closed: true })).id })
  }],
  ['Batal wisuda in the open gelombang', 'a Batal wisuda student in the open gelombang', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, roundId: (await makeRound()).id, batal: 'Pindah' })
  }],
  ['Hadir without the tick', 'Hadir without the wisuda fee ticked', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
    const r = await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ closed: true })).id, outcome: 'hadir' })
    await ownerDb.execute(sql`update wisuda_records set fee_paid_at = null where id = ${r.id}`)
  }],
  ['Sudah diwisuda and in the open gelombang', 'a Sudah diwisuda student in the open gelombang', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
    await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ name: 'Gelombang 1', closed: true })).id, outcome: 'hadir' })
    await ownerDb.execute(sql`insert into wisuda_entries (round_id, student_profile_id, joined_at) values (${(await makeRound({ name: 'Gelombang 2' })).id}, ${s.profileId}, now())`)
  }],
  ['a closed gelombang without Status alumni', 'a student who went through a closed round but has no Status alumni', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ closed: true })).id, outcome: 'tidak_ikut' })
  }],
  ['waiting while the open gelombang takes the laporan day', 'a student waiting while the open gelombang takes their laporan day', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
    const body = new FormData()
    body.set('studentProfileId', s.profileId)
    body.set('file', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'laporan.pdf'))
    expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
    await graduateWithNilai(app, s.profileId)
    // Opened past the API, which would have taken the waiting student in
    await makeRound({ registrationClosesOn: '2099-03-31' })
  }],
  ['a D3 waiting with no tugas akhir day', 'a waiting Lulus whose final document day is missing', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    // The magang is finished with its laporan, but no tugas akhir ever came in
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  }],
  ['Lulus through Luluskan with a failed nilai ujian laporan magang', LULUS_UJIAN, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    await gradeAll(s.profileId, 'ujian_laporan', 0)
  }],
  ['Lulus through Luluskan with a nilai ujian laporan magang from two of its three dosen', LULUS_UJIAN, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    await ownerDb.execute(sql`update exam_grades set score_materi = null where role = 'penguji_2'`)
  }],
  ['a D3 Lulus through Luluskan with no tugas akhir', LULUS_TA, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  }],
  ['a D3 Lulus through Luluskan with a nilai tugas akhir of 0', LULUS_TA, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    await passTugasAkhir(s.profileId)
    await gradeAll(s.profileId, 'tugas_akhir', 0)
  }],
  ['Lulus through Luluskan with a mata kuliah set to 0', 'Lulus through Luluskan with a mata kuliah whose latest nilai is missing or 0', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    const row = await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: (await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })).id, score: 80 })
    await ownerDb.execute(sql`update enrollments set score_kehadiran = 0, score_tugas = 0, score_sikap = 0, score_praktik = 0, score_ujian = 0 where id = ${row.enrollmentId}`)
  }],
  ['a No Sertifikat on a student who is In house', 'a No Sertifikat on an entry that is not Lulus', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await ownerDb.execute(sql`update student_profiles set certificate_number = 1 where id = ${s.profileId}`)
  }],
  ['a wisuda record on a student who is not Lulus', 'Lulus without a wisuda record, or a wisuda record on a student who is not Lulus', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId })
    await ownerDb.execute(sql`delete from status_periods where student_profile_id = ${s.profileId} and status = 'lulus'`)
    await ownerDb.execute(sql`update status_periods set current = true where student_profile_id = ${s.profileId}`)
  }],
]

test.each(WISUDA_BREAKS)('broken: %s', async (_, name, breakIt) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'pass' })
  await breakIt()
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'broken', count: 1 })
})

// Every magang rule against a row that breaks it, written as the owner past the API (and within the table checks): a
// rule only ever seen passing could be wrong. One bad row can break several rules, so each is checked on its own.
const ONGOING = 'Training without exactly one ongoing magang, or an ongoing magang on a profile that is not Training'
const TRAINING_DAY = 'a Training period with no magang, or not starting on its magang\'s first place day'
const END_DAY = 'a period a magang\'s end began that does not start on that magang\'s end day'
const PEMBIMBING = 'Training under a pembimbing who is not an active dosen'
const SAME_PLACE = 'two consecutive places of one magang at the same Tempat magang'
const UNDATED = 'a magang place with no day that is not the first place of an imported magang'
const OVERLAP = 'a magang that starts before the previous magang of its entry ended'
const LULUS_LAPORAN = 'Lulus whose latest magang has no laporan akhir'
const LAPORAN_DAY = 'a laporan received on a day that is not the WITA day of the moment it came in'
const SAME_DOSEN = 'one dosen as two graders of one exam'
const OLD_NILAI = 'an old single nilai column (magang_score, tugas_akhir_score, examiner_id, tugas_akhir.score) filled in'
// The base: a Training student made as the import makes one (from_import), Mulai 1 Sep 2026. `otherId` is a second
// student, In house with no magang, for the rules that reach across profiles.
const MAGANG_BREAKS: [string, string, (m: { profileId: string; magangId: string; otherId: string }) => ReturnType<typeof sql>][] = [
  ['a nilai ujian laporan magang part with no laporan', 'nilai ujian laporan magang parts on a magang without its laporan akhir',
    (m) => sql`insert into exam_grades (exam, magang_id, role, score_bimbingan) values ('ujian_laporan', ${m.magangId}, 'pembimbing', 80)`],
  ['the magang\'s dosen pembimbing as its penguji 1', SAME_DOSEN,
    (m) => sql`insert into exam_grades (exam, magang_id, role, dosen_id) select 'ujian_laporan', id, 'penguji_1', supervisor_id from magang where id = ${m.magangId}`],
  ['Training whose magang ended', ONGOING, (m) => sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali' where id = ${m.magangId}`],
  ['a running magang on an In house profile', ONGOING, (m) => sql`update status_periods set status = 'in_house' where student_profile_id = ${m.profileId} and current`],
  ['a magang with no place', 'a magang with no place', (m) => sql`delete from magang_places where magang_id = ${m.magangId}`],
  ['an undated place made after the dated first one', UNDATED, (m) => sql`insert into magang_places (magang_id, partner_id, started_on) select magang_id, partner_id, null from magang_places where magang_id = ${m.magangId}`],
  ['an undated first place on a magang the app made', UNDATED, (m) => sql`with made as (update magang set from_import = false where id = ${m.magangId}) update magang_places set started_on = null where magang_id = ${m.magangId}`],
  ['a place after the magang ended', 'a magang place that starts after its magang\'s ended_on', (m) => sql`with ended as (update magang set ended_on = '2026-10-01', ended_as = 'kembali' where id = ${m.magangId})
    insert into magang_places (magang_id, partner_id, started_on) select magang_id, partner_id, '2026-10-05' from magang_places where magang_id = ${m.magangId}`],
  ['a place after today', 'a magang, place or laporan date after today', (m) => sql`update magang_places set started_on = (now() at time zone 'Asia/Makassar')::date + 1 where magang_id = ${m.magangId}`],
  ['a laporan received after today', 'a magang, place or laporan date after today', (m) => sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali',
    laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = (now() at time zone 'Asia/Makassar')::date + 1, laporan_received_at = now() + interval '1 day' where id = ${m.magangId}`],
  // 23:30 WITA on 5 Oct is 15:30 UTC: its WITA day is the 5th, not the 6th
  ['a laporan day that is not its moment\'s WITA day', LAPORAN_DAY, (m) => sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali',
    laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-06', laporan_received_at = '2026-10-05T15:30:00Z' where id = ${m.magangId}`],
  ['Lulus on a magang back without its laporan', LULUS_LAPORAN, (m) => sql`with ended as (update magang set ended_on = '2026-10-01', ended_as = 'kembali' where id = ${m.magangId})
    update status_periods set status = 'lulus' where student_profile_id = ${m.profileId} and current`],
  ['a Training Sejak that is not its first place\'s day', TRAINING_DAY, (m) => sql`update status_periods set started_on = '2026-09-02' where student_profile_id = ${m.profileId} and current`],
  ['a Training Sejak with an unknown Mulai', TRAINING_DAY, (m) => sql`update magang_places set started_on = null where magang_id = ${m.magangId}`],
  ['a Training period with no magang', TRAINING_DAY, (m) => sql`update status_periods set magang_id = null where student_profile_id = ${m.profileId} and current`],
  ['a period the end began, for a magang that has not ended', END_DAY, (m) => sql`insert into status_periods (student_profile_id, student_id, seq, status, started_on, current, magang_id)
    select student_profile_id, student_id, 2, 'in_house', '2026-10-05', false, magang_id from status_periods where student_profile_id = ${m.profileId}`],
  ['a later magang that starts while the earlier one runs', OVERLAP, (m) => sql`with later as (insert into magang (student_profile_id, supervisor_id, ended_on, ended_as)
    select student_profile_id, supervisor_id, '2026-10-01', 'kembali' from magang where id = ${m.magangId} returning id)
    insert into magang_places (magang_id, partner_id, started_on) select later.id, pl.partner_id, '2026-09-15' from later, magang_places pl where pl.magang_id = ${m.magangId}`],
  ['the running magang\'s dosen switched off', PEMBIMBING, (m) => sql`update users set is_active = false where id = (select supervisor_id from magang where id = ${m.magangId})`],
  ['the running magang\'s dosen no longer a dosen', PEMBIMBING, (m) => sql`delete from user_roles where role = 'dosen' and user_id = (select supervisor_id from magang where id = ${m.magangId})`],
  ['a move to the place the student was at', SAME_PLACE,
    (m) => sql`insert into magang_places (magang_id, partner_id, started_on) select magang_id, partner_id, '2026-10-01' from magang_places where magang_id = ${m.magangId}`],
]

test.each(MAGANG_BREAKS)('broken: %s', async (_, name, breakIt) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const other = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const m = firstRow([...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[])
  expect(defined((await checkData(ownerDb, rule))[0]).status).toBe('pass')
  await ownerDb.execute(breakIt({ profileId: s.profileId, magangId: m.id, otherId: other.profileId }))
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'broken', count: 1 })
})

test('the database refuses a second undated place in one magang', async () => {
  // Made as the import makes it: the first place has no day
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  await expect(ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, started_on) select pl.magang_id, pl.partner_id, null from magang_places pl
    join magang m on m.id = pl.magang_id where m.student_profile_id = ${s.profileId}`)).rejects.toMatchObject({ cause: { code: '23505', constraint_name: 'magang_places_one_undated' } })
})

// The laporan's own rules are table checks: a laporan whole or absent, only on a magang back from Kembali, not before
// that end, and "ended by the laporan" only with one. The invariant on Kembali is kept for the nightly run.
test('the database keeps the laporan whole, on a magang back from Kembali, not before its end', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const laporan = sql`laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-05', laporan_received_at = '2026-10-05T03:00:00Z'`
  const cases: [ReturnType<typeof sql>, string][] = [
    [sql`update magang set ${laporan} where student_profile_id = ${s.profileId}`, 'magang_laporan_kembali'],
    [sql`update magang set ended_on = '2026-10-01', ended_as = 'berhenti', ${laporan} where student_profile_id = ${s.profileId}`, 'magang_laporan_kembali'],
    [sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali', laporan_drive_id = 'drive-x' where student_profile_id = ${s.profileId}`, 'magang_laporan_whole'],
    // The moment is part of the whole: a laporan without it is refused too
    [sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali', laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-05' where student_profile_id = ${s.profileId}`, 'magang_laporan_whole'],
    [sql`update magang set ended_on = '2026-10-10', ended_as = 'kembali', ${laporan} where student_profile_id = ${s.profileId}`, 'magang_laporan_after_end'],
    [sql`update magang set ended_on = '2026-10-01', ended_as = 'kembali', ended_by_laporan = true where student_profile_id = ${s.profileId}`, 'magang_ended_by_laporan'],
  ]
  for (const [statement, constraint] of cases) await expect(ownerDb.execute(statement), constraint).rejects.toMatchObject({ cause: { code: '23514', constraint_name: constraint } })
  expect(defined((await checkData(ownerDb, RULES.filter((r) => r.name === 'a laporan akhir on a magang that did not end Kembali')))[0]).status).toBe('pass')
})

test('a Training profile with no known Sejak and a magang with no known Mulai agree', async () => {
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect(await brokenNames()).toEqual([])
})

// Every rule in RULES has a broken case (the brief's Step 1): a rule only ever seen passing could be wrong. The cases are
// WISUDA_BREAKS and MAGANG_BREAKS above and OTHER_BREAKS below; HELD ones are rules the database itself keeps, whose broken
// row it refuses, so the rule is the nightly run's backstop.
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const PERIOD_DAYS = 'a period that starts before the one before it, after today, or with no day after the first'
const OTHER_BREAKS: [string, string, () => Promise<unknown>][] = [
  ['one dosen as penguji 1 and 2 of the ujian laporan', SAME_DOSEN, async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
    const dosen = (await makeDosen()).id
    await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id) select 'ujian_laporan', m.id, x.role::grader_role, ${dosen}
      from magang m, (values ('penguji_1'), ('penguji_2')) x(role) where m.student_profile_id = ${s.profileId}`)
  }],
  // The magang's dosen pembimbing may grade the tugas akhir; two roles of the tugas akhir may not share one
  ['one dosen as pembimbing and penguji 1 of the tugas akhir', SAME_DOSEN, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    const dosen = (await makeDosen()).id
    await ownerDb.execute(sql`with t as (insert into tugas_akhir (student_profile_id) values (${s.profileId}) returning id)
      insert into exam_grades (exam, tugas_akhir_id, role, dosen_id) select 'tugas_akhir', t.id, x.role::grader_role, ${dosen} from t, (values ('pembimbing'), ('penguji_1')) x(role)`)
  }],
  ['a nilai tugas akhir part with no document', 'nilai tugas akhir parts on a tugas akhir without its document', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    await ownerDb.execute(sql`with t as (insert into tugas_akhir (student_profile_id) values (${s.profileId}) returning id)
      insert into exam_grades (exam, tugas_akhir_id, role, dosen_id, score_materi) select 'tugas_akhir', t.id, 'penguji_1', ${(await makeDosen()).id}, 70 from t`)
  }],
  // Before this release is deployed production must have none (deploy/README.md); each column on its own
  ...(['magang_score = 80', 'tugas_akhir_score = 80', 'examiner_id = supervisor_id'] as const).map((set): [string, string, () => Promise<unknown>] => [`old column: magang ${set}`, OLD_NILAI, async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
    await ownerDb.execute(sql`update magang set ${sql.raw(set)} where student_profile_id = ${s.profileId}`)
  }]),
  ...(['examiner_id', 'score'] as const).map((column): [string, string, () => Promise<unknown>] => [`old column: tugas_akhir ${column}`, OLD_NILAI, async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3' })
    const dosen = (await makeDosen()).id
    // tugas_akhir.score needs a document and a penguji (tugas_akhir_score_needs_document)
    await ownerDb.execute(column === 'score'
      ? sql`insert into tugas_akhir (student_profile_id, drive_id, name, received_on, received_at, examiner_id, score) values (${s.profileId}, 'drive-x', 'x.pdf', '2026-10-05', '2026-10-05T03:00:00Z', ${dosen}, 80)`
      : sql`insert into tugas_akhir (student_profile_id, examiner_id) values (${s.profileId}, ${dosen})`)
  }]),
  ['no current period', 'an entry without exactly one current period', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
    await ownerDb.execute(sql`update status_periods set current = false where student_profile_id = ${s.profileId}`)
  }],
  ['a current period that is not the latest', 'a current period that is not its entry\'s latest', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
    await ownerDb.execute(sql`insert into status_periods (student_profile_id, student_id, seq, status, reason, started_on, current) values (${s.profileId}, ${s.studentId}, 2, 'cuti', 'Sakit', '2026-04-01', false)`)
  }],
  ['a class held by a program and the one it continued from', 'a class held by a program and by an earlier program of the same student', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
    const course = await makeCourse('MK101')
    const k = await makeCohort({ intakeYear: 2026 })
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    const d2 = firstRow([...(await ownerDb.execute(sql`insert into student_profiles (student_id, level, jurusan_id, intake_year, angkatan, previous_profile_id)
      select student_id, 'd2', jurusan_id, intake_year, angkatan, id from student_profiles where id = ${s.profileId} returning id`))] as { id: string }[])
    const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${course.id}, 1) returning id`))] as { id: string }[])
    await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id, left_reason, left_at) values (${s.profileId}, ${o.id}, 'status', now())`)
    await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id) values (${d2.id}, ${o.id})`)
  }],
  ['a period after today', PERIOD_DAYS, () => makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti', statusSince: tomorrow })],
  ['an undated first period on an entry the app made', 'an undated first status period on an entry the import did not make', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    await ownerDb.execute(sql`update student_profiles set from_import = false where id = ${s.profileId}`)
  }],
  ['Batal wisuda on a student who was Hadir', 'a Batal wisuda record with a Hadir entry', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
    const r = await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ closed: true })).id, outcome: 'hadir' })
    await ownerDb.execute(sql`update wisuda_records set batal_reason = 'Pindah', batal_at = now() where id = ${r.id}`)
  }],
  ['a ceremony the day before Pendaftaran tutup', 'a gelombang whose ceremony is before its Pendaftaran tutup', () => makeRound({ registrationClosesOn: '2026-05-10', ceremonyAt: '2026-05-09T02:00:00.000Z' })],
  // 23:30 WITA on the 10th is 15:30 UTC: its WITA day is the 10th, so it is not before a Pendaftaran tutup of the 10th
  ['a ceremony the day of Pendaftaran tutup is fine, broken only a day earlier', 'a gelombang whose ceremony is before its Pendaftaran tutup', async () => {
    await makeRound({ name: 'Gelombang 1', registrationClosesOn: '2026-05-10', ceremonyAt: '2026-05-10T15:30:00.000Z' })
    await ownerDb.execute(sql`update graduation_rounds set closed_at = now() where name = 'Gelombang 1'`)
    await makeRound({ name: 'Gelombang 2', registrationClosesOn: '2026-05-10', ceremonyAt: '2026-05-09T15:30:00.000Z' })
  }],
  ['an alumni Sejak after today', 'an alumni Sejak after today', () => makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01', alumniStatus: 'landbase', alumniSince: tomorrow })],
  ['a class held after leaving its kelas', 'a class of the term under way, or a later one, held in a kelas the student is not in', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
    const a = await makeCohort({ intakeYear: 2026, label: 'A' })
    const b = await makeCohort({ intakeYear: 2026, label: 'B' })
    const s = await makeStudent({ nim: '26FBS1001', cohortId: a.id })
    const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${a.id}, ${(await makeCourse('MK101')).id}, 1) returning id`))] as { id: string }[])
    await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id) values (${s.profileId}, ${o.id})`)
    await ownerDb.execute(sql`update cohort_memberships set ended_at = now() where student_profile_id = ${s.profileId}`)
    await ownerDb.execute(sql`insert into cohort_memberships (student_profile_id, cohort_id) values (${s.profileId}, ${b.id})`)
  }],
  ['a Cuti student still in a class of this term', 'a student in a class of the term under way, or a later one, who is not In house', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    const s = await makeStudent({ nim: '26FBS1001', cohortId: k.id, status: 'cuti' })
    const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${(await makeCourse('MK101')).id}, 1) returning id`))] as { id: string }[])
    await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id) values (${s.profileId}, ${o.id})`)
  }],
  ['an In house member left out of the kelas classes', 'an In house kelas member with no row in any of the kelas\'s classes this term', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    await makeStudent({ nim: '26FBS1001', cohortId: k.id })
    // A class of the member's own kurikulum (a kelas mixes programs, so only those count)
    const mk = await makeCourse('MK101')
    await makePackage({ semester: 1, courseIds: [mk.id] })
    await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${mk.id}, 1)`)
  }],
  ['a switched-off dosen still teaching', 'a class of a term that is not over taught by someone who is not an active dosen', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${(await makeCourse('MK101')).id}, 1) returning id`))] as { id: string }[])
    const d = await makeDosen()
    await ownerDb.execute(sql`insert into offering_lecturers (offering_id, user_id) values (${o.id}, ${d.id})`)
    await ownerDb.execute(sql`update users set is_active = false where id = ${d.id}`)
  }],
  ['a switched-off dosen pengganti on a meeting to come', 'a future meeting taught by someone who is not an active dosen', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${(await makeCourse('MK101')).id}, 1) returning id`))] as { id: string }[])
    const m = firstRow([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at) values (${o.id}, '2099-09-07', '08:00', '2099-09-07', '08:00', '10:00') returning id`))] as { id: string }[])
    const d = await makeDosen()
    await ownerDb.execute(sql`insert into meeting_lecturers (meeting_id, user_id) values (${m.id}, ${d.id})`)
    await ownerDb.execute(sql`update users set is_active = false where id = ${d.id}`)
  }],
  ['in a kelas of another jurusan', 'a student in two kelas at once, or in a kelas of another jurusan or intake', async () => {
    const hk = await makeCohort({ jurusan: 'HK', level: 'd1', intakeYear: 2026, label: 'A' })
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    await ownerDb.execute(sql`insert into cohort_memberships (student_profile_id, cohort_id) values (${s.profileId}, ${hk.id})`)
  }],
  ['in a kelas of the other gelombang', 'a student in two kelas at once, or in a kelas of another jurusan or intake', async () => {
    const nr = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A', intakeWave: 'non_reguler' })
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    await ownerDb.execute(sql`insert into cohort_memberships (student_profile_id, cohort_id) values (${s.profileId}, ${nr.id})`)
  }],
  ['an entry changed with no audit row', 'a student changed without an audit row', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    await ownerDb.execute(sql`update student_profiles set updated_at = created_at + interval '1 hour' where id = ${s.profileId}`)
  }],
  ['a tugas akhir on a D2 entry', 'a tugas_akhir on an entry whose level has none', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2' })
    await ownerDb.execute(sql`insert into tugas_akhir (student_profile_id) values (${s.profileId})`)
  }],
  ['Naik program with no entry after it', 'a Naik program entry that no entry continues from', async () => {
    const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
    await setStatus(s.profileId, 'naik_program')
  }],
  ['continued from an In house entry', 'an entry continued from one that is not Lulus or Naik program, from another jurusan, or from a level not lower', async () => {
    const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1' })
    const d2 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId, status: 'keluar' })
    await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d1.profileId} where id = ${d2.profileId}`)
  }],
  ['Naik program, still in a kelas', 'a Naik program entry still in a kelas', async () => {
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    const s = await makeStudent({ nim: '26FBS1001', cohortId: k.id })
    await setStatus(s.profileId, 'naik_program')
  }],
  ['Lulus, still in a kelas', 'a Lulus entry still in a kelas', async () => {
    const k = await makeCohort({ intakeYear: 2026, label: 'A' })
    const s = await makeStudent({ nim: '26FBS1001', cohortId: k.id, status: 'lulus' })
    await ownerDb.execute(sql`update cohort_memberships set ended_at = null where student_profile_id = ${s.profileId}`)
  }],
]
// [what breaks, the rule, the constraint that refuses it, the statement]
const HELD: [string, string, string, () => Promise<unknown>][] = [
  ['one course twice in a term', 'two classes of one course in one term for one student', 'enrollments_one_course_per_term', async () => {
    const term = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
    const course = await makeCourse('MK101')
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    for (const label of ['A', 'B']) {
      const k = await makeCohort({ intakeYear: 2026, label })
      const o = firstRow([...(await ownerDb.execute(sql`insert into class_offerings (term_id, cohort_id, course_id, semester) values (${term.id}, ${k.id}, ${course.id}, 1) returning id`))] as { id: string }[])
      await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id) values (${s.profileId}, ${o.id})`)
    }
  }],
  ['a laporan on a magang that did not end Kembali', 'a laporan akhir on a magang that did not end Kembali', 'magang_laporan_kembali', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
    return ownerDb.execute(sql`update magang set laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-05', laporan_received_at = '2026-10-05T03:00:00Z' where student_profile_id = ${s.profileId}`)
  }],
  ['two open gelombang', 'a student with more than one entry in an open gelombang', 'graduation_rounds_one_open', async () => {
    await makeRound({ name: 'Gelombang 1' })
    return makeRound({ name: 'Gelombang 2' })
  }],
  ['two studying entries of one person', 'one person with two profiles in In house, Training or Cuti', 'status_periods_one_studying', async () => {
    const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'keluar' })
    await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
    return ownerDb.execute(sql`update status_periods set status = 'in_house', reason = null where student_profile_id = ${d1.profileId}`)
  }],
  ['a Total bayar with no Sudah bayar', 'a student with a Total bayar but no Sudah bayar', 'students_total_needs_paid', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    return ownerDb.execute(sql`update students set total_fee = 1000, paid_amount = null where id = ${s.studentId}`)
  }],
  ['an ujian laporan pembimbing row with a dosen', 'an ujian laporan pembimbing row with its own dosen, or another grader without one', 'exam_grades_pembimbing_dosen', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
    return ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id) select 'ujian_laporan', id, 'pembimbing', supervisor_id from magang where student_profile_id = ${s.profileId}`)
  }],
  ['a negative Total bayar', 'a negative Total bayar', 'students_total_min', async () => {
    const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
    return ownerDb.execute(sql`update students set total_fee = -1000, paid_amount = 0 where id = ${s.studentId}`)
  }],
]
const COVERED = () => new Set([...WISUDA_BREAKS, ...MAGANG_BREAKS, ...OTHER_BREAKS, ...HELD].map(([, name]) => name))

test('a D1 Lulus whose later D2 classes have no nilai yet, a Lulus the upload made, and a semester not started are not reported for mata kuliah', async () => {
  const rule = RULES.filter((r) => r.name === 'Lulus through Luluskan with a mata kuliah whose latest nilai is missing or 0')
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', closed: true })
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: d1.profileId, laporanOn: '2026-10-05' })
  const [mk101, mk102] = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  await tookCourse(d1.profileId, { courseId: mk101, termId: (await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })).id, score: 80 })
  const d2 = await makeStudent({ nim: '24FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', intakeYear: 2027, statusSince: '2027-01-01' })
  await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d1.profileId} where id = ${d2.profileId}`)
  // The same course again and another one, no nilai yet
  for (const courseId of [mk101, mk102]) await tookCourse(d2.profileId, { courseId, termId: term.id, score: null })
  // Lulus by the upload before nilai existed: left out, like the nilai magang rule
  const old = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: old.profileId, laporanOn: '2026-10-05', via: 'unggah' })
  await tookCourse(old.profileId, { courseId: (await makeCourse('MK103')).id, termId: term.id, score: null })
  // A semester not started yet takes no nilai, so its row is left out too
  await tookCourse(d1.profileId, { courseId: (await makeCourse('MK104')).id, termId: (await makeTerm({ academicYear: 2028, kind: 'ganjil' })).id, score: null })
  expect(await checkData(ownerDb, rule)).toMatchObject([{ status: 'pass' }])
})

// Decision 2026-12-12: a nilai sebelum sistem of the entry's own chain passes a mata kuliah whose counted class row has no
// final; a final of 0 still fails, and another student's or another course's nilai sebelum sistem covers nothing
test('the Lulus mata kuliah rule passes a missing final a nilai sebelum sistem covers, and reports a 0 and one covered by another course or student', async () => {
  const rule = RULES.filter((r) => r.name === 'Lulus through Luluskan with a mata kuliah whose latest nilai is missing or 0')
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const [p1, p3, p9] = [(await makeCourse('MKP1')).id, (await makeCourse('MKP3')).id, (await makeCourse('MKP9')).id]
  const lulus = async (nim: string, rows: [string, number | 'partial'][], priors: string[]) => {
    const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    for (const [courseId, score] of rows) {
      const { enrollmentId } = await tookCourse(s.profileId, { courseId, termId: term.id, score: score === 'partial' ? null : score })
      if (score === 'partial') await ownerDb.execute(sql`update enrollments set score_kehadiran = 70 where id = ${enrollmentId}`)
    }
    for (const courseId of priors) await ownerDb.execute(sql`insert into prior_course_grades (student_profile_id, course_id, semester, sks, score) values (${s.profileId}, ${courseId}, 1, 2, 80)`)
    return s.profileId
  }
  await lulus('24FBS1011', [[p1, 'partial']], [p1])
  const otherCourse = await lulus('24FBS1012', [[p1, 'partial']], [p9])
  const zero = await lulus('24FBS1013', [[p3, 0]], [p3])
  const result = firstRow(await checkData(ownerDb, rule))
  expect([result.status, result.count]).toEqual(['broken', 2])
  expect(result.sample.map((r) => `${r.student_profile_id} ${r.code}`).sort()).toEqual([`${otherCourse} MKP1`, `${zero} MKP3`].sort())
})

// ...and Buat kelas kuliah skips a course a nilai sebelum sistem passed (passedBefore), so the class rule asks no row of it
test('the class rule passes a member whose every class this term is a course a nilai sebelum sistem passed', async () => {
  const rule = RULES.filter((r) => r.name === 'an In house kelas member with no row in any of the kelas\'s classes this term')
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const k = await makeCohort({ intakeYear: 2026, label: 'A' })
  const mk1 = (await makeCourse('MK101')).id
  await makePackage({ semester: 1, courseIds: [mk1] })
  const s = await makeStudent({ cohortId: k.id, nim: '26FBS2001' })
  await ownerDb.execute(sql`insert into prior_course_grades (student_profile_id, course_id, semester, sks, score) values (${s.profileId}, ${mk1}, 1, 2, 80)`)
  const cookie = await cookieFor(app)
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: k.id, semester: 1 }] } })).status).toBe(200)
  expect(Number(defined((await ownerDb.execute(sql`select count(*) from enrollments where student_profile_id = ${s.profileId}`))[0]).count)).toBe(0)
  expect(await checkData(ownerDb, rule)).toMatchObject([{ status: 'pass' }])
})

// R6: Buat kelas kuliah skips a course passed in an earlier term; a later change of that nilai to 0 or empty joins no one
// (a retake is a hand add), so the class rule doesn't ask for a row of a course the chain took before, whatever the result
test('the class rule passes a member skipped for a course taken in an earlier term, after its nilai drops to 0 or empty, and one whose classes were all passed', async () => {
  const rule = RULES.filter((r) => r.name === 'an In house kelas member with no row in any of the kelas\'s classes this term')
  const past = await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const k = await makeCohort({ intakeYear: 2026, label: 'A' })
  const [mk1, mk2] = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  await makePackage({ semester: 1, courseIds: [mk1] })
  const s = await makeStudent({ cohortId: k.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  const { enrollmentId, offeringId } = await tookCourse(s.profileId, { courseId: mk1, termId: past.id, score: 80, cohortId: k.id })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: k.id, semester: 1 }] } })).status).toBe(200)
  expect(await checkData(ownerDb, rule)).toMatchObject([{ status: 'pass' }])
  for (const score of [0, null]) {
    const put = await call(app, 'PUT', `/api/class-offerings/${offeringId}/nilai`, { cookie, json: { rows: [{ enrollmentId, scores: { kehadiran: score, tugas: score, sikap: score, praktik: score, ujian: score } }] } })
    expect(put.status).toBe(200)
    expect(await checkData(ownerDb, rule)).toMatchObject([{ status: 'pass' }])
  }

  // Every class of the kelas this term is a course both members passed before: R6 joins them to none, and the rule agrees
  const k2 = await makeCohort({ intakeYear: 2026, label: 'B' })
  await makePackage({ semester: 2, courseIds: [mk1, mk2] })
  for (const nim of ['26FBS2002', '26FBS2003']) {
    const m = await makeStudent({ cohortId: k2.id, nim })
    for (const courseId of [mk1, mk2]) await tookCourse(m.profileId, { courseId, termId: past.id, score: 75 })
  }
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: k2.id, semester: 2 }] } })).status).toBe(200)
  expect(Number(defined((await ownerDb.execute(sql`select count(*) from class_offerings where cohort_id = ${k2.id} and term_id = ${term.id}`))[0]).count)).toBe(2)
  expect(await checkData(ownerDb, rule)).toMatchObject([{ status: 'pass' }])
})

test('every rule in RULES has a broken case', () => {
  expect(RULES.filter((r) => !COVERED().has(r.name)).map((r) => r.name)).toEqual([])
  expect([...COVERED()].filter((name) => !RULES.some((r) => r.name === name))).toEqual([])
})

test.each(OTHER_BREAKS)('broken: %s', async (_, name, breakIt) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  await breakIt()
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'broken' })
})

test.each(HELD)('held by the database: %s', async (_, name, constraint, breakIt) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  expect(defined((await checkData(ownerDb, rule))[0]).status).toBe('pass')
  await expect(breakIt(), constraint).rejects.toMatchObject({ cause: { constraint_name: constraint } })
  expect(defined((await checkData(ownerDb, rule))[0]).status).toBe('pass')
})

test('the database keeps a Tidak ikut reason off an entry that ended Hadir or Tidak hadir, and the automatic mark on Tidak ikut', async () => {
  const round = await makeRound({ closed: true })
  const hadir = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
  const absent = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', alumniStatus: 'alumni', status: 'lulus' })
  await makeCandidate({ profileId: hadir.profileId, roundId: round.id, outcome: 'hadir' })
  await makeCandidate({ profileId: absent.profileId, roundId: round.id, outcome: 'tidak_hadir' })
  for (const s of [hadir, absent]) {
    await expect(ownerDb.execute(sql`update wisuda_entries set tidak_ikut_reason = 'Kerja' where student_profile_id = ${s.profileId}`))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'wisuda_entries_reason_only_tidak_ikut' } })
    await expect(ownerDb.execute(sql`update wisuda_entries set tidak_ikut_auto = true where student_profile_id = ${s.profileId}`))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'wisuda_entries_auto_is_tidak_ikut' } })
  }
  // A reason with no outcome yet (the open gelombang) is allowed, and an automatic one needs the Tidak ikut outcome and its reason
  const open = await makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: open.profileId, roundId: (await makeRound({ name: 'Gelombang 2' })).id, tidakIkut: 'Kerja' })
  await expect(ownerDb.execute(sql`update wisuda_entries set tidak_ikut_auto = true where student_profile_id = ${open.profileId}`))
    .rejects.toMatchObject({ cause: { constraint_name: 'wisuda_entries_auto_is_tidak_ikut' } })
})
