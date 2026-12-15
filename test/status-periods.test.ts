// Every program entry keeps a dated status history (spec §4): the current status is the latest period, and every
// Urungkan removes the latest period instead of putting back a saved "before" value
import { and, eq, isNull } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { uploadLaporan } from '../src/modules/magang/laporan.ts'
import { magang } from '../src/modules/magang/schema.ts'
import { addStep, periodsOf, removeLatestPeriod } from '../src/modules/students/periods.ts'
import { cohortMemberships, statusPeriods, studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, createUser, jurusanId, kelasFor, lanjutBody, loginAs, makeCohort, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const today = witaDate(new Date())
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const patch = (cookie: string, id: string, json: object) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json })
const fixPeriod = (cookie: string, id: string, periodId: string, json: object) => call(app, 'PATCH', `/api/students/${id}/periods/${periodId}`, { cookie, json })
const periods = (profileId: string) => periodsOf(db, profileId)
const rows = (profileId: string) => db.select().from(statusPeriods).where(eq(statusPeriods.studentProfileId, profileId))

test('a new student has one current In house period', async () => {
  const b = { nim: '26FBS1001', name: 'Ayu Lestari', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890' } as const
  const res = await call(app, 'POST', '/api/students', { cookie: await cookieFor(app), json: { ...b, cohortId: await kelasFor(b) } })
  expect(res.status).toBe(201)
  const { id, status, statusSince } = await res.json()
  expect({ status, statusSince }).toEqual({ status: 'in_house', statusSince: today })
  expect(await rows(id)).toMatchObject([{ seq: 1, status: 'in_house', startedOn: today, reason: null, current: true, magangId: null }])
  expect(await periods(id)).toHaveLength(1)
})

test('Cuti adds a period with its reason and keeps the In house one', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  expect((await patch(await cookieFor(app), s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-04-01' })).status).toBe(200)
  expect(await periods(s.profileId)).toMatchObject([
    { seq: 2, status: 'cuti', startedOn: '2026-04-01', reason: 'Sakit' },
    { seq: 1, status: 'in_house', startedOn: '2026-03-01', reason: null },
  ])
})

test('two changes on the same day keep their order', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  expect((await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: today })).status).toBe(200)
  expect((await patch(cookie, s.profileId, { status: 'in_house', statusSince: today })).status).toBe(200)
  expect((await periods(s.profileId)).map((p) => [p.seq, p.status, p.startedOn])).toEqual([[3, 'in_house', today], [2, 'cuti', today], [1, 'in_house', '2026-03-01']])
  const { removed, current } = await db.transaction((tx) => removeLatestPeriod(tx, s.profileId))
  expect([removed.status, removed.seq, current.status, current.seq]).toEqual(['in_house', 3, 'cuti', 2])
  expect(await rows(s.profileId)).toMatchObject([{ seq: 1, current: false }, { seq: 2, current: true }])
})

test('a period can\'t start before the current one or after today', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-03' })
  const add = (startedOn: string) => db.transaction((tx) => addStep(tx, s.profileId, { status: 'cuti', startedOn, reason: 'Sakit' }))
  await expect(add('2026-03-02')).rejects.toMatchObject({ status: 400, code: 'PERIOD_DATE', message: expect.stringContaining('3 Mar 2026') })
  await expect(add(tomorrow)).rejects.toMatchObject({ status: 400, code: 'PERIOD_DATE', message: expect.stringContaining('3 Mar 2026') })
  expect(await add('2026-03-03')).toMatchObject({ seq: 2, status: 'cuti', startedOn: '2026-03-03', reason: 'Sakit' })
})

test('the database refuses a second studying entry for one student', async () => {
  const d1 = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const d2 = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId, status: 'keluar' })
  await ownerDb.update(statusPeriods).set({ current: false }).where(eq(statusPeriods.studentProfileId, d2.profileId))
  await expect(db.insert(statusPeriods).values({ studentProfileId: d2.profileId, studentId: d1.studentId, seq: 2, status: 'cuti', reason: 'Sakit', startedOn: today, current: true }))
    .rejects.toMatchObject({ cause: { code: '23505', constraint_name: 'status_periods_one_studying' } })
})

test('the database refuses a Cuti without a reason', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  await expect(db.insert(statusPeriods).values({ studentProfileId: s.profileId, studentId: s.studentId, seq: 2, status: 'cuti', startedOn: today, current: false }))
    .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'status_periods_reason_needed' } })
  await expect(db.insert(statusPeriods).values({ studentProfileId: s.profileId, studentId: s.studentId, seq: 2, status: 'in_house', reason: 'Sakit', startedOn: today, current: false }))
    .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'status_periods_reason_needed' } })
})

test('Perbaiki a Cuti date moves only between its neighbours', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-04-01' })
  await patch(cookie, s.profileId, { status: 'in_house', statusSince: '2026-05-01' })
  const cuti = defined((await periods(s.profileId))[1])
  for (const startedOn of ['2026-02-28', '2026-05-02']) {
    const res = await fixPeriod(cookie, s.profileId, cuti.id, { startedOn })
    expect(res.status, startedOn).toBe(400)
    expect((await res.json()).error).toMatchObject({ code: 'PERIOD_DATE', message: expect.stringMatching(/1 Mar 2026.*1 Mei 2026/) })
  }
  const res = await fixPeriod(cookie, s.profileId, cuti.id, { startedOn: '2026-04-15', reason: 'Sakit tifus' })
  expect(res.status).toBe(200)
  expect((await periods(s.profileId))[1]).toMatchObject({ id: cuti.id, startedOn: '2026-04-15', reason: 'Sakit tifus' })
})

test('a closed entry\'s periods are locked: a Cuti before Lulus no longer moves', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-04-01' })
  await db.transaction((tx) => addStep(tx, s.profileId, { status: 'lulus', startedOn: today }))
  const list = await periods(s.profileId)
  const lulus = defined(list[0], 'the Lulus period')
  const cuti = defined(list[1], 'the Cuti period')
  for (const p of [lulus, cuti]) {
    const res = await fixPeriod(cookie, s.profileId, p.id, { startedOn: '2026-04-02' })
    expect([res.status, (await res.json()).error.code], p.status).toEqual([400, 'PERIOD_LOCKED'])
  }
  const history = await (await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie })).json()
  expect(history.periods.map((p: { editable: boolean }) => p.editable)).toEqual([false, false, false])
})

test('a Training period\'s date is fixed through the magang', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  const started = await call(app, 'POST', '/api/magang/start', { cookie, json: { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id, since: '2026-04-01' } })
  expect((await started.json()).changed).toBe(1)
  const training = firstRow(await periods(s.profileId))
  const res = await fixPeriod(cookie, s.profileId, training.id, { startedOn: '2026-04-02' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'PERIOD_FROM_MAGANG', message: 'Tanggal ini dicatat lewat magang. Ubah lewat Perbaiki di bagian Magang mahasiswa.' })
  expect(defined((await periods(s.profileId))[0]).startedOn).toBe('2026-04-01')
})

test('history lists periods newest first with who recorded them', async () => {
  const staff = await createUser({ name: 'Ni Kadek Staf', roles: ['staf_akademik'] })
  const cookie = await loginAs(app, staff)
  const b = { nim: '26FBS1001', name: 'Ayu Lestari', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890' } as const
  const { id } = await (await call(app, 'POST', '/api/students', { cookie, json: { ...b, cohortId: await kelasFor(b) } })).json()
  await patch(cookie, id, { status: 'cuti', statusReason: 'Sakit' })
  const history = await (await call(app, 'GET', `/api/students/${id}/history`, { cookie })).json()
  expect(history.periods).toEqual([
    { id: expect.any(String), status: 'cuti', startedOn: today, reason: 'Sakit', by: 'Ni Kadek Staf', editable: true },
    { id: expect.any(String), status: 'in_house', startedOn: today, reason: null, by: 'Ni Kadek Staf', editable: true },
  ])
})

test('Lanjut program and its undo leave the D1 entry\'s periods exactly as before', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const s = await makeStudent({ nim: '25FBS1001', cohortId: kelas.id, statusSince: '2025-08-01' })
  await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-02-01' })
  const before = await periods(s.profileId)
  const d2 = await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie, json: await lanjutBody({ level: 'd2' }) })
  expect(d2.status).toBe(201)
  expect((await periods(s.profileId))[0]).toMatchObject({ status: 'naik_program', startedOn: today })
  const undone = await call(app, 'POST', `/api/students/${(await d2.json()).id}/cancel-continue`, { cookie })
  expect(undone.status).toBe(200)
  expect(await undone.json()).toMatchObject({ status: 'cuti', statusSince: '2026-02-01', statusReason: 'Sakit' })
  expect(await periods(s.profileId)).toEqual(before)
  expect(await db.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, s.profileId), isNull(cohortMemberships.endedAt)))).toEqual([{ cohortId: kelas.id }])
})

test('Urungkan mulai magang returns the student to the period before, with its date', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  const before = await periods(s.profileId)
  await call(app, 'POST', '/api/magang/start', { cookie, json: { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id, since: '2026-04-01' } })
  const undone = await call(app, 'POST', '/api/magang/undo', { cookie, json: { ids: [s.profileId], step: 'mulai' } })
  expect((await undone.json()).changed).toBe(1)
  expect(await periods(s.profileId)).toEqual(before)
  expect(await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).json()).toMatchObject({ status: 'in_house', statusSince: '2026-03-01' })
})

test('Urungkan unggah laporan returns the student to the period before, with its date', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', totalFee: 20_000_000, ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const before = await periods(s.profileId)
  await uploadLaporan({ studentProfileId: s.profileId, file: new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])], 'laporan.pdf') }, { id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null })
  // The upload records the Kembali today; Lulus waits for the nilai and Luluskan
  expect((await periods(s.profileId))[0]).toMatchObject({ status: 'in_house', startedOn: today })
  expect((await call(app, 'POST', '/api/magang/laporan/undo', { cookie, json: { studentProfileId: s.profileId } })).status).toBeLessThan(300)
  expect(await periods(s.profileId)).toEqual(before)
  expect(await db.select({ endedAs: magang.endedAs }).from(magang).where(eq(magang.studentProfileId, s.profileId))).toEqual([{ endedAs: null }])
})

test('bulk Ubah status skips and names a student whose date is before their current period, and changes the rest', async () => {
  const early = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', statusSince: '2026-03-01' })
  const late = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', name: 'Budi', statusSince: '2026-05-01' })
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie: await cookieFor(app), json: { target: { ids: [early.profileId, late.profileId] }, status: 'cuti', reason: 'Sakit', since: '2026-04-01' } })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    changed: 1, changedIds: [early.profileId],
    skipped: [{ id: late.profileId, nim: '26FBS1002', name: 'Budi', reason: 'PERIOD_DATE', message: expect.stringContaining('1 Mei 2026') }],
  })
  expect((await periods(early.profileId))[0]).toMatchObject({ status: 'cuti', startedOn: '2026-04-01' })
  expect(await periods(late.profileId)).toHaveLength(1)
})

test('the database keeps a Status alumni only on an entry whose current period is Lulus, and keeps that Lulus period', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const alumni = () => db.update(studentProfiles).set({ alumniStatus: 'alumni', alumniSince: today }).where(eq(studentProfiles.id, s.profileId))
  await expect(alumni()).rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'student_profiles_alumni_needs_lulus' } })
  await db.transaction((tx) => addStep(tx, s.profileId, { status: 'lulus', startedOn: today }))
  await alumni()
  await expect(db.transaction((tx) => removeLatestPeriod(tx, s.profileId))).rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'student_profiles_alumni_needs_lulus' } })
  // Nor turned into another status in place
  await expect(db.update(statusPeriods).set({ status: 'in_house' }).where(and(eq(statusPeriods.studentProfileId, s.profileId), eq(statusPeriods.current, true))))
    .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'student_profiles_alumni_needs_lulus' } })
  expect(defined((await periods(s.profileId))[0]).status).toBe('lulus')
})

test('Perbaiki refuses a reason for a status that keeps none', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  const first = firstRow(await periods(s.profileId))
  const res = await fixPeriod(cookie, s.profileId, first.id, { startedOn: '2026-03-02', reason: 'Sakit' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'PERIOD_REASON', message: 'Alasan hanya untuk Cuti dan Keluar. Kosongkan alasannya, lalu simpan lagi.' })
  expect((await periods(s.profileId))[0]).toMatchObject({ startedOn: '2026-03-01', reason: null })
})

test('bulk Cuti from Training ends the magang on that day and ties the Cuti period to it', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const m = firstRow(await db.select().from(magang).where(eq(magang.studentProfileId, s.profileId)))
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [s.profileId] }, status: 'cuti', reason: 'Sakit', since: '2026-10-05' } })
  expect(await res.json()).toMatchObject({ changed: 1, skipped: [] })
  expect((await rows(s.profileId)).sort((a, b) => a.seq - b.seq)).toMatchObject([{ status: 'training', magangId: m.id }, { seq: 2, status: 'cuti', startedOn: '2026-10-05', reason: 'Sakit', magangId: m.id, current: true }])
  expect(await db.select().from(magang).where(eq(magang.studentProfileId, s.profileId))).toMatchObject([{ endedOn: '2026-10-05', endedAs: 'berhenti' }])
})

test('a status and a kelas are changed one at a time, as their classes follow each in turn', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ code: 'FBS-26A' })
  const other = await makeCohort({ code: 'FBS-26B' })
  const s = await makeStudent({ nim: '26FBS1001', level: 'd1', cohortId: kelas.id })
  const both = await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', cohortId: other.id })
  expect([both.status, (await both.json()).error.code]).toEqual([400, 'STATUS_AND_KELAS'])
  expect(await periods(s.profileId)).toMatchObject([{ status: 'in_house' }])
  // The same kelas sent again with a status is no kelas change
  expect((await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', cohortId: kelas.id })).status).toBe(200)
})

// SAK-80: Perbaiki sends only what changed, so a colleague's new day stays when only the reason is fixed, and the other way
test('Perbaiki takes the reason alone or the day alone, leaving the other as a colleague left it', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  await patch(cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-04-01' })
  const cuti = defined((await periods(s.profileId))[0])
  // A colleague moved the day; this save fixes only the reason
  expect((await fixPeriod(cookie, s.profileId, cuti.id, { startedOn: '2026-04-05' })).status).toBe(200)
  expect((await fixPeriod(cookie, s.profileId, cuti.id, { reason: 'Sakit tifus' })).status).toBe(200)
  expect((await periods(s.profileId))[0]).toMatchObject({ status: 'cuti', startedOn: '2026-04-05', reason: 'Sakit tifus' })
})

// SAK-82: the later entry starts on or after the day the earlier one ended (Naik program or Lulus), never before it
test('Perbaiki can\'t move a Lanjut program entry\'s first day to before the earlier entry\'s Naik program day', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const s = await makeStudent({ nim: '25FBS1001', cohortId: kelas.id, statusSince: '2025-08-01' })
  const d2 = await (await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie, json: await lanjutBody({ level: 'd2' }) })).json()
  const first = firstRow(await periods(d2.id))
  const res = await fixPeriod(cookie, d2.id, first.id, { startedOn: '2026-01-15' })
  expect([res.status, (await res.json()).error?.code]).toEqual([400, 'PERIOD_DATE'])
  expect(defined((await periods(d2.id))[0]).startedOn).toBe(today)
})
