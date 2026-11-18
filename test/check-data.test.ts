import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { RULES, checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { runCheck } from '../src/scripts/check-data.ts'
import { call, cookieFor, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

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
  // Only the first period may have no day (an imported entry's)
  await ownerDb.execute(sql`update status_periods set started_on = case seq when 1 then null else '2026-04-01'::date end where student_profile_id = ${s.profileId}`)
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
  expect(await brokenNames()).toContain('an alumni Sejak after today or before 2000')
})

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
    // Opened past the API, which would have taken the waiting student in
    await makeRound({ registrationClosesOn: '2099-03-31' })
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
// Every magang and dosen pembimbing rule, by name: each needs a broken case below
const MAGANG_RULES = [
  ONGOING, TRAINING_DAY, END_DAY, PEMBIMBING, SAME_PLACE, UNDATED, OVERLAP, LULUS_LAPORAN, LAPORAN_DAY,
  'a magang with no place',
  'a magang place that starts after its magang\'s ended_on',
  'a magang, place or laporan date after today',
]
// The base: a Training student made as the import makes one (from_import), Mulai 1 Sep 2026. `otherId` is a second
// student, In house with no magang, for the rules that reach across profiles.
const MAGANG_BREAKS: [string, string, (m: { profileId: string; magangId: string; otherId: string }) => ReturnType<typeof sql>][] = [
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
  const [m] = [...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[]
  expect((await checkData(ownerDb, rule))[0].status).toBe('pass')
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
  expect((await checkData(ownerDb, RULES.filter((r) => r.name === 'a laporan akhir on a magang that did not end Kembali')))[0].status).toBe('pass')
})

test('a Training profile with no known Sejak and a magang with no known Mulai agree', async () => {
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect(await brokenNames()).toEqual([])
})

test('every magang rule has a broken case above', () => {
  expect(MAGANG_RULES.filter((name) => !RULES.some((r) => r.name === name))).toEqual([])
  expect([...new Set(MAGANG_BREAKS.map(([, name]) => name))].sort()).toEqual([...MAGANG_RULES].sort())
})
