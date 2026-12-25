// The laporan akhir on the magang, Luluskan, and their Urungkan
import { expect, test } from 'vitest'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { formatTanggal, witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { kasirSyncedAt, syncKasir } from '../src/modules/kasir/service.ts'
import { examAverageSql } from '../src/modules/magang/exam-sql.ts'
import { luluskan, undoLaporan, uploadLaporan } from '../src/modules/magang/laporan.ts'
import { courseGaps } from '../src/modules/offerings/nilai-math.ts'
import { enrollments } from '../src/modules/offerings/schema.ts'
import { examGrades, magang, magangPlaces, tugasAkhir } from '../src/modules/magang/schema.ts'
import { undoStepOf } from '../src/modules/magang/service.ts'
import { addStep } from '../src/modules/students/periods.ts'
import { statusPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import { seedGraduate } from '../src/scripts/seed-graduate.ts'
import { aspects, call, cookieFor, createUser, gradeExam, graduateWithNilai, lanjutBody, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, passCourses, profileOf, studentView, tookCourse } from './helpers.ts'
import { fakeDrive } from './fake-drive.ts'
import { fakeKasir } from './fake-kasir.ts'
import { closeAllHadir, gradeAll, makeRound, passNilai, passTugasAkhir } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const pdf = (name = 'laporan.pdf') => new File([PDF], name)
// Read at each use, not when the file loads, so a run crossing midnight WITA still matches what the API wrote
const today = () => witaDate(new Date())
// Far in the future, so "on or before Pendaftaran tutup" holds whenever the suite runs
const OPEN = { registrationClosesOn: '2099-03-31' }
// A ceremony that has passed, in a gelombang that still takes today's laporan: its day is on or after Pendaftaran tutup,
// so both are today, the ceremony at the start of it
const passed = () => ({ registrationClosesOn: today(), ceremonyAt: new Date(`${today()}T00:00:00+08:00`).toISOString() })

const send = async (studentProfileId: string, o: { file?: File; returnedOn?: string } = {}) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', o.file ?? pdf())
  if (o.returnedOn) body.set('returnedOn', o.returnedOn)
  return app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })
}
const preview = async (id: string) => call(app, 'GET', `/api/magang/laporan/preview?studentProfileId=${id}`, { cookie: await cookieFor(app) })
const post = async (path: string, json: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const luluskanIds = (ids: string[]) => post('/api/magang/luluskan', { target: { ids } })
const undoUpload = (studentProfileId: string) => post('/api/magang/laporan/undo', { studentProfileId })
const undoLulus = (studentProfileId: string) => post('/api/magang/lulus/undo', { ids: [studentProfileId] })
const nilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, ...json } })
// The nilai ujian laporan magang passed and every mata kuliah taken passed, then Luluskan: the one way to Lulus since 2026-11-28
const lulusNow = async (profileId: string) => {
  await passNilai(profileId)
  await passCourses(profileId)
  expect(await (await luluskanIds([profileId])).json()).toMatchObject({ changed: 1 })
}
// A Lulus the upload made before 2026-11-28, as it still sits in the data: no nilai, lulus_via 'unggah'
const asOldUploadLulus = async (profileId: string) => {
  await lulusNow(profileId)
  await db.update(wisudaRecords).set({ lulusVia: 'unggah' }).where(eq(wisudaRecords.studentProfileId, profileId))
  await db.delete(examGrades).where(inArray(examGrades.magangId, db.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, profileId))))
}
// A result as it should answer: with the time kasir's figures last came in (read after the call that synced them)
const synced = <T extends object>(o: T) => ({ ...o, kasirSyncedAt: kasirSyncedAt()?.toISOString() ?? null })
const staffActor = async () => ({ id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null })
const placement = async () => ({ ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })

type Who = { nim: string; name?: string; totalFee?: number | null; outstandingBalance?: number; cohortId?: string }
// In house from 1 Aug 2026, then Mulai magang at Hotel A on 1 Sep 2026, as staff record it
async function training(o: Who) {
  const s = await makeStudent({ jurusan: 'FBS', level: 'd1', statusSince: '2026-08-01', ...o })
  const res = await post('/api/magang/start', { target: { ids: [s.profileId] }, ...(await placement()), since: '2026-09-01' })
  expect((await res.json()).changed).toBe(1)
  return s
}
const kembali = async (profileId: string, on = '2026-10-20') =>
  expect((await (await post('/api/magang/return', { target: { ids: [profileId] }, on })).json()).changed).toBe(1)
// Back from the tempat magang on 20 Oct 2026: Menunggu laporan
async function returned(o: Who) {
  const s = await training(o)
  await kembali(s.profileId)
  return s
}
// Training as the import leaves it (the entry's first period), from a day the test picks
const imported = async (o: Who & { statusSince?: string }) =>
  makeStudent({ jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ...(await placement()), ...o })

const magangOf = (profileId: string) => db.select().from(magang).where(eq(magang.studentProfileId, profileId))
const periods = (profileId: string) => db.select({ status: statusPeriods.status, startedOn: statusPeriods.startedOn, magangId: statusPeriods.magangId })
  .from(statusPeriods).where(eq(statusPeriods.studentProfileId, profileId)).orderBy(desc(statusPeriods.seq))
// The wisuda record, with the word and open gelombang wisuda_status gives it
const candidateOf = async (profileId: string) => firstRow(await db
  .select({ id: wisudaRecords.id, word: wisudaStatus.word, roundId: wisudaStatus.roundId, feePaidAt: wisudaRecords.feePaidAt, lulusVia: wisudaRecords.lulusVia })
  .from(wisudaRecords).innerJoin(wisudaStatus, eq(wisudaStatus.recordId, wisudaRecords.id)).where(eq(wisudaRecords.studentProfileId, profileId)))
const listed = async (query: string) => (await studentView(app, query, await cookieFor(app))) as {
  items: { id: string; magang: Record<string, unknown> }[]; facets: { magang: { value: string; count: number }[] }
}

test('a laporan for a Training student asks the return day and ends the magang kembali that day', async () => {
  const s = await training({ nim: '24FBS1001', name: 'Ayu' })
  expect(await (await preview(s.profileId)).json()).toMatchObject({ needsReturnDate: true })
  const res = await send(s.profileId, { returnedOn: '2026-10-20' })
  expect(res.status, await res.clone().text()).toBe(200)
  const m = firstRow(await magangOf(s.profileId))
  expect(m).toMatchObject({
    endedOn: '2026-10-20', endedAs: 'kembali', endedByLaporan: true,
    laporanDriveId: 'drive-1', laporanName: '24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', laporanReceivedOn: today(),
  })
  // In house from the day they came back, waiting for the nilai and Luluskan: the upload never makes Lulus (owner, 2026-11-28)
  expect(await periods(s.profileId)).toEqual([
    { status: 'in_house', startedOn: '2026-10-20', magangId: m.id },
    { status: 'training', startedOn: '2026-09-01', magangId: m.id },
    { status: 'in_house', startedOn: '2026-08-01', magangId: null },
  ])

  // Left out, the return day is today
  const t = await training({ nim: '24FBS1002' })
  expect((await send(t.profileId)).status).toBe(200)
  const n = firstRow(await magangOf(t.profileId))
  expect(n).toMatchObject({ endedOn: today(), endedAs: 'kembali', endedByLaporan: true, laporanReceivedOn: today() })
  expect((await periods(t.profileId)).slice(0, 2)).toEqual([
    { status: 'in_house', startedOn: today(), magangId: n.id },
    { status: 'training', startedOn: '2026-09-01', magangId: n.id },
  ])
  // The Kembali is audited on the student, as every magang end is
  expect(await db.select({ entityId: auditLogs.entityId }).from(auditLogs).where(eq(auditLogs.action, 'magang.returned')).orderBy(auditLogs.id)).toEqual([{ entityId: s.profileId }, { entityId: t.profileId }])
  expect(await db.select().from(wisudaRecords)).toEqual([])
  expect(await checkData(ownerDb).then((r) => r.filter((x) => x.status === 'broken').map((x) => x.name))).toEqual([])
})

test('a lunas student\'s laporan waits for the nilai; Luluskan then makes them Lulus into the open gelombang', async () => {
  const round = await makeRound(OPEN)
  const s = await returned({ nim: '24FBS1001', name: 'Ayu', totalFee: 20_000_000 })
  const res = await send(s.profileId)
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await res.json()).toEqual({ outcome: 'diterima' })
  // Biaya kuliah lunas is not enough: no Lulus and no wisuda until the nilai are in and Luluskan is pressed
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  expect(await db.select().from(wisudaRecords)).toEqual([])
  // The magang stays as Kembali left it, now with its laporan; only the Drive id and name are kept
  expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: '2026-10-20', endedAs: 'kembali', endedByLaporan: false, laporanDriveId: 'drive-1', laporanReceivedOn: today() }])
  expect(fakeDrive.uploads.map((u) => [u.name, u.bytes.length])).toEqual([['24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', PDF.length]])
  await lulusNow(s.profileId)
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'lulus', statusSince: today() })
  expect(await candidateOf(s.profileId)).toMatchObject({ roundId: round.id, word: 'belum_bayar', feePaidAt: null, lulusVia: 'luluskan' })
  // The gelombang lists them with the laporan
  const list = await (await call(app, 'GET', `/api/graduation-rounds/${round.id}/candidates`, { cookie: await cookieFor(app) })).json()
  expect(list).toMatchObject([{ studentProfileId: s.profileId, word: 'belum_bayar', laporan: { name: '24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', url: `/api/students/${s.profileId}/laporan`, receivedOn: today() } }])
  // The laporan downloads through the app, never as a Drive link (owner, 2026-12-04): Staf Akademik and Pimpinan, not dosen
  for (const role of ['staf_akademik', 'pimpinan'] as const) {
    const res = await call(app, 'GET', list[0].laporan.url, { cookie: await cookieFor(app, role) })
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringContaining('Laporan%20akhir.pdf')])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  }
  expect((await call(app, 'GET', list[0].laporan.url, { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'GET', `/api/students/${s.profileId}/tugas-akhir`, { cookie: await cookieFor(app) })).status).toBe(404)
  // No page data carries a Drive link or file id
  for (const path of [`/api/students/${s.profileId}`, `/api/graduation-rounds/${round.id}/candidates`, '/api/students', `/api/students/${s.profileId}/changes`]) {
    expect(JSON.stringify(await (await call(app, 'GET', path, { cookie: await cookieFor(app) })).json())).not.toMatch(/drive/i)
  }
  const audited = await db.select({ action: auditLogs.action, entityId: auditLogs.entityId }).from(auditLogs).where(inArray(auditLogs.action, ['magang.laporan_uploaded', 'student.lulus'])).orderBy(auditLogs.id)
  expect(audited).toEqual([{ action: 'magang.laporan_uploaded', entityId: s.profileId }, { action: 'student.lulus', entityId: s.profileId }])
})

test('a student who isn\'t lunas keeps the laporan, stays In house and is listed as menunggu_lunas', async () => {
  await makeRound(OPEN)
  const s = await training({ nim: '24FBS1001', totalFee: 20_000_000, outstandingBalance: 1_500_000 })
  const res = await send(s.profileId)
  expect(await res.json()).toEqual({ outcome: 'diterima' })
  // Back from the tempat magang today, by the upload; no Lulus and no wisuda yet
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: today() })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: today(), endedAs: 'kembali', laporanDriveId: 'drive-1', laporanReceivedOn: today() }])
  expect(await db.select().from(wisudaRecords)).toEqual([])
  const waiting = await listed('magang=menunggu_lunas')
  expect(waiting.items.map((i) => i.id)).toEqual([s.profileId])
  expect(defined(waiting.items[0]).magang).toMatchObject({ state: 'menunggu_lunas', laporan: { name: expect.stringContaining('Laporan akhir.pdf'), url: `/api/students/${s.profileId}/laporan`, receivedOn: today() }, ujianLaporan: { average: null, done: 0 } })
  expect((await listed('magang=menunggu_laporan')).items).toEqual([])
  expect((await listed('')).facets.magang).toEqual([
    { value: 'belum', count: 0 }, { value: 'sedang', count: 0 }, { value: 'menunggu_laporan', count: 0 }, { value: 'tugas_akhir', count: 0 }, { value: 'menunggu_lunas', count: 1 },
  ])
})

test('Luluskan makes a now-lunas student with a passed nilai ujian laporan magang Lulus today and skips the others, naming what is missing', async () => {
  const round = await makeRound(OPEN)
  const owes = { totalFee: 20_000_000, outstandingBalance: 1_000_000 }
  const a = await training({ nim: '24FBS1001', ...owes })
  const b = await training({ nim: '24FBS1002', name: 'Budi', ...owes })
  for (const s of [a, b]) {
    expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passNilai(s.profileId)
  }
  // Kasir records a's payment in full and part of b's; Luluskan reads kasir again
  fakeKasir.configured = true
  fakeKasir.accounts = [
    { nim: '24FBS1001', name: 'Kasir', totalFee: 20_000_000, paidAmount: 20_000_000 },
    { nim: '24FBS1002', name: 'Kasir', totalFee: 20_000_000, paidAmount: 19_750_000 },
  ]
  const res = await luluskanIds([a.profileId, b.profileId])
  expect(await res.json()).toEqual(synced({
    changed: 1, changedIds: [a.profileId],
    skipped: [{ id: b.profileId, nim: '24FBS1002', name: 'Budi', reason: 'BIAYA_KULIAH_BELUM_LUNAS', message: 'Biaya kuliah belum lunas (sisa Rp 250.000). Luluskan setelah kasir mencatat lunas.' }],
  }))
  expect(await profileOf(a.profileId)).toMatchObject({ status: 'lulus', statusSince: today() })
  expect(await profileOf(b.profileId)).toMatchObject({ status: 'in_house' })
  // a joins the open gelombang: the laporan came in before its Pendaftaran tutup
  expect(await db.select({ studentProfileId: wisudaRecords.studentProfileId, roundId: wisudaStatus.roundId, lulusVia: wisudaRecords.lulusVia }).from(wisudaRecords).innerJoin(wisudaStatus, eq(wisudaStatus.recordId, wisudaRecords.id)))
    .toEqual([{ studentProfileId: a.profileId, roundId: round.id, lulusVia: 'luluskan' }])
  // The laporan stays as it came in
  expect(await magangOf(a.profileId)).toMatchObject([{ laporanDriveId: 'drive-1', laporanReceivedOn: today() }])

  // Anyone not ready is skipped and named, with what to do: the nilai are checked after the laporan and before biaya kuliah
  fakeKasir.configured = false
  const inMagang = await training({ nim: '24FBS1003' })
  const back = await returned({ nim: '24FBS1004' })
  const cuti = await makeStudent({ nim: '24FBS1005', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const noNilai = await returned({ nim: '24FBS1006' })
  const partly = await returned({ nim: '24FBS1007' })
  const failed = await returned({ nim: '24FBS1008' })
  for (const s of [noNilai, partly, failed]) expect((await send(s.profileId)).status).toBe(200)
  // Two of the three dosen (pembimbing and penguji 1) have given their parts; the average waits for the third
  expect((await nilai(partly.profileId, { exam: 'ujian_laporan', role: 'pembimbing', scores: aspects('pembimbing', 70) })).status).toBe(200)
  expect((await nilai(partly.profileId, { exam: 'ujian_laporan', role: 'penguji_1', dosenId: (await makeDosen()).id, scores: aspects('penguji_1', 90) })).status).toBe(200)
  expect((await gradeExam(app, failed.profileId, 'ujian_laporan', 0)).status).toBe(200)
  const again = await (await luluskanIds([a.profileId, inMagang.profileId, back.profileId, cuti.profileId, noNilai.profileId, partly.profileId, failed.profileId])).json()
  expect(again.changed).toBe(0)
  const byId = (rows: string[][]) => rows.sort((x, y) => defined(x[0]).localeCompare(defined(y[0])))
  expect(byId(again.skipped.map((x: { id: string; reason: string; message: string }) => [x.id, x.reason, x.message]))).toEqual(byId([
    [a.profileId, 'BUKAN_IN_HOUSE', 'Sudah Lulus. Muat ulang daftar Laporan diterima.'],
    [inMagang.profileId, 'LAPORAN_BELUM_ADA', 'Masih magang. Unggah laporan akhir dulu; tanggal kembalinya ikut dicatat.'],
    [back.profileId, 'LAPORAN_BELUM_ADA', 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu.'],
    [cuti.profileId, 'BUKAN_IN_HOUSE', 'Statusnya Cuti. Ubah statusnya ke In house dulu, lalu luluskan.'],
    [noNilai.profileId, 'NILAI_BELUM_ADA', 'Nilai ujian laporan magangnya belum lengkap (0 dari 3 dosen). Isi nilainya dulu, lalu luluskan.'],
    [partly.profileId, 'NILAI_BELUM_ADA', 'Nilai ujian laporan magangnya belum lengkap (2 dari 3 dosen). Isi nilainya dulu, lalu luluskan.'],
    [failed.profileId, 'NILAI_TIDAK_LULUS', 'Nilai ujian laporan magangnya 0, jadi tidak lulus. Unggah laporan yang sudah diperbaiki, lalu isi nilai ujiannya yang baru.'],
  ]))
})

// A 0 typed for every part is a real nilai, not an empty one (Review Focus 3): three dosen at 0 average 0 and fail; a
// pembimbing at 1.5 with both penguji at 0 averages 0.5, which passes (above 0)
test('Luluskan passes an average of 0.5 and skips an average of 0', async () => {
  await makeRound(OPEN)
  fakeKasir.configured = false
  const low = await returned({ nim: '24FBS1001' })
  const zero = await returned({ nim: '24FBS1002' })
  for (const s of [low, zero]) {
    expect((await send(s.profileId)).status).toBe(200)
    expect((await gradeExam(app, s.profileId, 'ujian_laporan', 0)).status).toBe(200)
  }
  expect((await nilai(low.profileId, { exam: 'ujian_laporan', role: 'pembimbing', scores: aspects('pembimbing', 1.5) })).status).toBe(200)
  const res = await (await luluskanIds([low.profileId, zero.profileId])).json()
  expect(res.changedIds).toEqual([low.profileId])
  expect(res.skipped).toMatchObject([{ id: zero.profileId, reason: 'NILAI_TIDAK_LULUS', message: expect.stringContaining('Nilai ujian laporan magangnya 0,') }])
})

// The Nilai filter, and with it the dashboard's siap diluluskan count (Laporan diterima + Nilai lulus), read the averages
// through nilaiStateSql, the same ones Luluskan reads
test('the Nilai filter and the siap diluluskan count agree with Luluskan: an incomplete, a failing and a passing average, for D3 the tugas akhir too', async () => {
  await makeRound(OPEN)
  fakeKasir.configured = false
  const back = async (nim: string, level: 'd1' | 'd3') => {
    const s = await makeStudent({ nim, jurusan: 'FBS', level, status: 'training', statusSince: '2026-02-01', ...(await placement()) })
    expect((await send(s.profileId)).status).toBe(200)
    return s.profileId
  }
  const ujianPartly = await back('24FBS1001', 'd1')
  const ujianFailed = await back('24FBS1002', 'd1')
  const ujianPassed = await back('24FBS1003', 'd1')
  const taPartly = await back('24FBS1004', 'd3')
  const taFailed = await back('24FBS1005', 'd3')
  const taPassed = await back('24FBS1006', 'd3')
  expect((await nilai(ujianPartly, { exam: 'ujian_laporan', role: 'pembimbing', scores: aspects('pembimbing', 80) })).status).toBe(200)
  await gradeAll(ujianFailed, 'ujian_laporan', 0)
  await gradeAll(ujianPassed, 'ujian_laporan', 80)
  for (const id of [taPartly, taFailed, taPassed]) {
    await gradeAll(id, 'ujian_laporan', 80)
    await passTugasAkhir(id)
  }
  await db.delete(examGrades).where(and(eq(examGrades.exam, 'tugas_akhir'), eq(examGrades.role, 'penguji_1'),
    eq(examGrades.tugasAkhirId, db.select({ id: tugasAkhir.id }).from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, taPartly)))))
  await gradeAll(taFailed, 'tugas_akhir', 0)
  const ids = async (query: string) => (await listed(query)).items.map((i) => i.id).sort()
  const expected = { belum: [ujianPartly, taPartly].sort(), gagal: [ujianFailed, taFailed].sort(), lulus: [ujianPassed, taPassed].sort() }
  for (const [state, want] of Object.entries(expected)) expect(await ids(`nilai=${state}`), state).toEqual(want)
  // The siap diluluskan count is the Laporan diterima list's Nilai lulus
  expect(await ids('magang=menunggu_lunas&nilai=lulus')).toEqual(expected.lulus)
  const res = await (await luluskanIds([ujianPartly, ujianFailed, ujianPassed, taPartly, taFailed, taPassed])).json()
  expect([...res.changedIds].sort()).toEqual(expected.lulus)
  const reasons = Object.fromEntries(res.skipped.map((x: { id: string; reason: string }) => [x.id, x.reason]))
  expect(reasons).toEqual({ [ujianPartly]: 'NILAI_BELUM_ADA', [taPartly]: 'NILAI_BELUM_ADA', [ujianFailed]: 'NILAI_TIDAK_LULUS', [taFailed]: 'NILAI_TIDAK_LULUS' })
  expect(res.skipped.find((x: { id: string }) => x.id === taFailed).message).toContain('Nilai tugas akhirnya 0')
})

test('the laporan day decides the gelombang: laporan before Pendaftaran tutup, Luluskan after, joins this one', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-03-31' })
  const actor = await staffActor()
  const early = await imported({ nim: '24FBS1001' })
  const late = await imported({ nim: '24FBS1002' })
  expect(await uploadLaporan({ studentProfileId: early.profileId, file: pdf() }, actor, new Date('2026-03-30T03:00:00Z'))).toEqual({ outcome: 'diterima' })
  await uploadLaporan({ studentProfileId: late.profileId, file: pdf() }, actor, new Date('2026-04-01T03:00:00Z'))
  for (const s of [early, late]) await passNilai(s.profileId)
  expect(await luluskan({ ids: [early.profileId, late.profileId] }, actor, new Date('2026-04-05T03:00:00Z'))).toMatchObject({ changed: 2, skipped: [] })
  // Lulus on the day Luluskan was pressed, never back-dated; the gelombang follows the day the laporan came in
  for (const s of [early, late]) expect(await profileOf(s.profileId)).toMatchObject({ status: 'lulus', statusSince: '2026-04-05' })
  expect((await candidateOf(early.profileId)).roundId).toBe(round.id)
  expect((await candidateOf(late.profileId)).roundId).toBeNull()
})

test('a laporan received at 23:30 WITA on the Pendaftaran tutup day joins that gelombang', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-03-31' })
  const actor = await staffActor()
  const a = await imported({ nim: '24FBS1001' })
  const b = await imported({ nim: '24FBS1002' })
  // 23:30 WITA on 31 March, and 00:30 WITA on 1 April
  expect(await uploadLaporan({ studentProfileId: a.profileId, file: pdf() }, actor, new Date('2026-03-31T15:30:00Z'))).toEqual({ outcome: 'diterima' })
  expect(await uploadLaporan({ studentProfileId: b.profileId, file: pdf() }, actor, new Date('2026-03-31T16:30:00Z'))).toEqual({ outcome: 'diterima' })
  expect(await magangOf(a.profileId)).toMatchObject([{ endedOn: '2026-03-31', laporanReceivedOn: '2026-03-31', laporanReceivedAt: new Date('2026-03-31T15:30:00Z') }])
  expect(await magangOf(b.profileId)).toMatchObject([{ endedOn: '2026-04-01', laporanReceivedOn: '2026-04-01', laporanReceivedAt: new Date('2026-03-31T16:30:00Z') }])
  for (const s of [a, b]) await passNilai(s.profileId)
  expect(await luluskan({ ids: [a.profileId, b.profileId] }, actor, new Date('2026-04-02T03:00:00Z'))).toMatchObject({ changed: 2 })
  expect((await candidateOf(a.profileId)).roundId).toBe(round.id)
  expect((await candidateOf(b.profileId)).roundId).toBeNull()
})

test('a Lulus D1 student with a D2 entry still counts as lunas for D1\'s wisuda', async () => {
  const round = await makeRound(OPEN)
  const d1 = await returned({ nim: '24FBS1001', totalFee: 20_000_000 })
  expect((await send(d1.profileId)).status).toBe(200)
  await lulusNow(d1.profileId)
  expect((await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  // Kasir raises the one payment account for D2's fee: by its figures nothing is paid off now
  await db.update(students).set({ totalFee: 45_000_000 }).where(eq(students.id, d1.studentId))
  const [c] = await (await call(app, 'GET', `/api/graduation-rounds/${round.id}/candidates`, { cookie: await cookieFor(app) })).json()
  expect(c).toMatchObject({ studentProfileId: d1.profileId, word: 'belum_bayar', sisa: null, missing: ['Biaya wisuda'] })
  // D1's wisuda goes on: its laporan is still replaced file only, and Terdaftar is not held back by biaya kuliah
  expect(await (await preview(d1.profileId)).json()).toEqual({ outcome: 'ganti_file', needsReturnDate: false })
  expect(await (await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [c.id] })).json()).toMatchObject({ changed: 1, skipped: [] })
  expect((await candidateOf(d1.profileId)).word).toBe('terdaftar')
})

test('with kasir down, Luluskan uses the stored figures and says when they came in; the upload never reads kasir', async () => {
  // One sync that worked, before the students exist (a sync clears the figures of every NIM kasir lacks)
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: '99XXX9999', name: 'Lain', totalFee: 1, paidAmount: 1 }]
  expect(await syncKasir()).toBe(true)
  const syncedAt = kasirSyncedAt()!.toISOString()
  fakeKasir.down = true
  const paid = await training({ nim: '24FBS1001', totalFee: 20_000_000 })
  const owes = await training({ nim: '24FBS1002', totalFee: 20_000_000, outstandingBalance: 1_000 })
  const calls = fakeKasir.calls
  expect(await (await preview(paid.profileId)).json()).toEqual({ outcome: 'diterima', needsReturnDate: true })
  for (const s of [paid, owes]) {
    expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passNilai(s.profileId)
  }
  expect(fakeKasir.calls).toBe(calls)
  expect(await (await luluskanIds([paid.profileId, owes.profileId])).json()).toMatchObject({
    changed: 1, skipped: [{ reason: 'BIAYA_KULIAH_BELUM_LUNAS', message: 'Biaya kuliah belum lunas (sisa Rp 1.000). Luluskan setelah kasir mencatat lunas.' }], kasirSyncedAt: syncedAt,
  })
  // Luluskan tried kasir first
  expect(fakeKasir.calls).toBeGreaterThan(calls)
  expect(kasirSyncedAt()!.toISOString()).toBe(syncedAt)
})

test('Urungkan unggah laporan undoes exactly what the upload did', async () => {
  await makeRound(OPEN)
  // Training, back today: the upload ended the magang
  const a = await training({ nim: '24FBS1001' })
  // Training, back on 20 Oct, lunas or not: the upload ended the magang that day
  const b = await training({ nim: '24FBS1002', totalFee: 20_000_000, outstandingBalance: 1_000 })
  const c = await training({ nim: '24FBS1003' })
  // Kembali on 20 Oct, then the laporan, lunas or not: the upload ended nothing
  const d = await returned({ nim: '24FBS1004' })
  const e = await returned({ nim: '24FBS1005', totalFee: 20_000_000, outstandingBalance: 1_000 })
  expect((await send(a.profileId)).status).toBe(200)
  expect((await send(b.profileId, { returnedOn: '2026-10-20' })).status).toBe(200)
  expect((await send(c.profileId, { returnedOn: '2026-10-20' })).status).toBe(200)
  expect((await send(d.profileId)).status).toBe(200)
  expect((await send(e.profileId)).status).toBe(200)
  for (const s of [a, b, c, d, e]) {
    const res = await undoUpload(s.profileId)
    expect(res.status, await res.clone().text()).toBe(204)
  }
  // Training again from Mulai, with the same magang running and no laporan
  for (const s of [a, b, c]) {
    expect(await profileOf(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01' })
    expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: null, endedAs: null, endedByLaporan: false, laporanDriveId: null, laporanName: null, laporanReceivedOn: null, laporanReceivedAt: null }])
  }
  // Back where Kembali left them: Menunggu laporan, with Urungkan kembali offered again
  for (const s of [d, e]) {
    expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
    expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: '2026-10-20', endedAs: 'kembali', laporanDriveId: null, laporanReceivedOn: null }])
    expect(await undoStepOf(db, s.profileId)).toBe('kembali')
  }
  expect(await db.select().from(wisudaRecords)).toEqual([])
  expect(fakeDrive.trashed).toEqual(['drive-1', 'drive-2', 'drive-3', 'drive-4', 'drive-5'])
  expect(await db.select({ entityId: auditLogs.entityId }).from(auditLogs).where(eq(auditLogs.action, 'magang.laporan_undone'))).toHaveLength(5)
  expect(await checkData(ownerDb).then((r) => r.filter((x) => x.status === 'broken').map((x) => x.name))).toEqual([])
})

test('Urungkan lulus after Luluskan keeps the laporan and returns the student to Menunggu lunas', async () => {
  await makeRound(OPEN)
  const s = await returned({ nim: '24FBS1001', totalFee: 20_000_000, outstandingBalance: 1_000 })
  expect((await send(s.profileId)).status).toBe(200)
  await db.update(students).set({ paidAmount: 20_000_000 }).where(eq(students.id, s.studentId))
  await lulusNow(s.profileId)
  const res = await undoLulus(s.profileId)
  expect([res.status, await res.json()]).toEqual([200, { changed: 1, changedIds: [s.profileId], skipped: [] }])
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: 'kembali', laporanDriveId: 'drive-1', laporanReceivedOn: today() }])
  expect(await db.select().from(wisudaRecords)).toEqual([])
  expect(fakeDrive.trashed).toEqual([])
  expect((await listed('magang=menunggu_lunas')).items.map((i) => i.id)).toEqual([s.profileId])
  expect(await db.select({ entityId: auditLogs.entityId }).from(auditLogs).where(eq(auditLogs.action, 'student.lulus_undone'))).toEqual([{ entityId: s.profileId }])
  // And Luluskan again
  expect(await (await luluskanIds([s.profileId])).json()).toMatchObject({ changed: 1 })
})

test('each undo refusal names its one cause', async () => {
  // Each cause on two students: a Lulus the upload made before 2026-11-28 (for Urungkan unggah laporan), one Luluskan did (for Urungkan lulus)
  const lulus = async (nim: string) => {
    const byUpload = await returned({ nim: `${nim}1` })
    const byLuluskan = await returned({ nim: `${nim}2` })
    for (const s of [byUpload, byLuluskan]) expect((await send(s.profileId)).status).toBe(200)
    await asOldUploadLulus(byUpload.profileId)
    await lulusNow(byLuluskan.profileId)
    const pair: [typeof byUpload, typeof byLuluskan] = [byUpload, byLuluskan]
    return pair
  }
  const act = async (action: string, profileId: string, extra: object = {}) =>
    expect((await post('/api/graduation-candidates/actions', { action, ids: [(await candidateOf(profileId)).id], ...extra })).status).toBe(200)
  // Diwisuda at a gelombang that has closed (which also gave a Status alumni: attendance is the cause named)
  const first = await makeRound({ name: 'Gelombang 1 · 2026', ...passed() })
  const attended = await lulus('24FBS100')
  for (const s of attended) await act('tandai_bayar', s.profileId)
  expect((await closeAllHadir(app, await cookieFor(app), first.id)).status).toBe(200)
  await makeRound({ name: 'Gelombang 2 · 2027', ...OPEN })
  const paid = await lulus('24FBS101')
  for (const s of paid) await act('tandai_bayar', s.profileId)
  const away = await lulus('24FBS102')
  for (const s of away) await act('tidak_ikut', s.profileId, { reason: 'Kerja' })
  const alumni = await lulus('24FBS103')
  expect((await post('/api/students/alumni-status', { target: { ids: alumni.map((s) => s.profileId) }, alumniStatus: 'landbase', workplace: 'Hotel X', since: '2026-01-05' })).status).toBe(200)
  const later = await lulus('24FBS104')
  for (const s of later) expect((await post(`/api/students/${s.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  // A transkrip was downloaded, which gave the No Sertifikat for good (the one kept as text, and one from before the text was)
  const numbered = await lulus('24FBS105')
  await ownerDb.update(studentProfiles).set({ certificateNumber: 7, certificateLabel: '0007/SPI-24/TD1/X/2026' }).where(eq(studentProfiles.id, defined(numbered[0]).profileId))
  await ownerDb.update(studentProfiles).set({ certificateNumber: 8 }).where(eq(studentProfiles.id, defined(numbered[1]).profileId))
  // SAK-54: the student page reads this, so it stops offering an Urungkan the API refuses
  const given = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()).certificateGiven
  expect([await given(defined(numbered[0]).profileId), await given(defined(numbered[1]).profileId), await given(defined(paid[0]).profileId)]).toEqual([true, true, false])

  const cases: [Awaited<ReturnType<typeof lulus>>, string, string][] = [
    [attended, 'UNDO_ATTENDED', 'Sudah tercatat di Gelombang 1 · 2026, yang sudah ditutup. Bila kehadirannya salah, perbaiki lewat Koreksi kehadiran dulu.'],
    [paid, 'UNDO_FEE_PAID', 'Biaya wisudanya sudah ditandai dibayar. Hapus tanda bayar dulu, lalu Urungkan lagi.'],
    [away, 'UNDO_TIDAK_IKUT', 'Sedang Tidak ikut di Gelombang 2 · 2027. Pilih Ikutkan gelombang ini dulu, lalu Urungkan lagi.'],
    [alumni, 'UNDO_ALUMNI', 'Status alumninya sudah diisi. Hapus status alumni dulu, lalu Urungkan lagi.'],
    [later, 'UNDO_LATER_PROGRAM', 'Mahasiswa ini sudah lanjut ke program berikutnya dari kelulusan ini. Urungkan lanjut program dulu, lalu Urungkan lagi.'],
  ]
  const nomor = (no: string) => `No Sertifikat ${no} sudah diberikan saat transkripnya diunduh. Minta Admin Sistem menarik nomor itu lewat Tarik kembali nomor di Pengaturan dokumen dulu, lalu Urungkan lagi.`
  const both = (message: string): [string, string] => [message, message]
  for (const [[byUpload, byLuluskan], code, [uploadMessage, lulusMessage]] of [
    ...cases.map(([pair, code, message]) => [pair, code, both(message)] as const),
    [numbered, 'UNDO_NOMOR_SERTIFIKAT', [nomor('0007/SPI-24/TD1/X/2026'), nomor('8')]] as const,
  ]) {
    const res = await undoUpload(byUpload.profileId)
    expect(res.status, code).toBe(409)
    expect((await res.json()).error, code).toEqual({ code, message: uploadMessage })
    // Urungkan lulus answers the same cause as a skip that names the student
    const bulk = await undoLulus(byLuluskan.profileId)
    expect([bulk.status, await bulk.json()], code).toEqual([200, { changed: 0, changedIds: [], skipped: [{ id: byLuluskan.profileId, nim: expect.any(String), name: expect.any(String), reason: code, message: lulusMessage }] }])
    for (const s of [byUpload, byLuluskan]) expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
  }
  expect(await db.select().from(wisudaRecords)).toHaveLength(12)
  expect(fakeDrive.trashed).toEqual([])
}, 20_000) // Twelve students taken through the flow: under a whole-suite run on CI it took over the 5 s default

test('only the latest step is undone: each Urungkan refuses the other step\'s Lulus, and a laporan with a later step', async () => {
  await makeRound(OPEN)
  const owes = { totalFee: 20_000_000, outstandingBalance: 1_000 }
  const inHouse = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  // Lulus the upload made before 2026-11-28: from Training (which ended the magang that day), and from In house after Kembali
  const fromTraining = await training({ nim: '24FBS1002' })
  const fromReturned = await returned({ nim: '24FBS1003' })
  // Lulus made by Luluskan, after the laporan and the nilai
  const byLuluskan = await returned({ nim: '24FBS1004' })
  // The laporan, then Cuti and back to In house: the laporan is no longer the latest step
  const thenCuti = await returned({ nim: '24FBS1005', ...owes })
  // Kembali, Cuti and back to In house, then the laporan: it is the latest step
  const cutiFirst = await returned({ nim: '24FBS1006', ...owes })
  const away = async (profileId: string) => {
    for (const json of [{ status: 'cuti', statusReason: 'Sakit', statusSince: today() }, { status: 'in_house', statusSince: today() }]) {
      expect((await call(app, 'PATCH', `/api/students/${profileId}`, { cookie: await cookieFor(app), json })).status).toBe(200)
    }
  }
  for (const s of [fromTraining, fromReturned, byLuluskan, thenCuti]) expect((await send(s.profileId)).status).toBe(200)
  for (const s of [fromTraining, fromReturned]) await asOldUploadLulus(s.profileId)
  expect((await gradeExam(app, byLuluskan.profileId, 'ujian_laporan')).status).toBe(200)
  await lulusNow(byLuluskan.profileId)
  await away(thenCuti.profileId)
  await away(cutiFirst.profileId)
  expect((await send(cutiFirst.profileId)).status).toBe(200)

  const changed = 'Langkah terakhirnya sudah berubah. Muat ulang halaman, lalu coba lagi.'
  const useLaporan = 'Lulus ini tercatat bersama unggah laporan akhir. Pakai Urungkan unggah laporan.'
  const refusals: [() => Promise<Response>, string, string][] = [
    [() => undoUpload(inHouse.profileId), 'LANGKAH_BERUBAH', changed],
    [() => undoUpload(byLuluskan.profileId), 'USE_URUNGKAN_LULUS', 'Urungkan lulus dulu, lalu urungkan laporannya.'],
    [() => undoUpload(thenCuti.profileId), 'LANGKAH_BERUBAH', `Statusnya In house sejak ${formatTanggal(today())}, setelah laporan ini diterima, jadi unggahannya tidak bisa diurungkan. Bila filenya salah, unggah yang benar untuk menggantinya.`],
  ]
  for (const [undo, code, message] of refusals) {
    const res = await undo()
    expect(res.status, code).toBe(409)
    expect((await res.json()).error, code).toEqual({ code, message })
  }
  // Urungkan lulus names each refusal as a skip, and still undoes the one it can: one request for all of them
  const mixed = await (await post('/api/magang/lulus/undo', { ids: [inHouse.profileId, fromTraining.profileId, fromReturned.profileId, byLuluskan.profileId, crypto.randomUUID()] })).json()
  expect(mixed).toMatchObject({ changed: 1, changedIds: [byLuluskan.profileId] })
  expect(mixed.skipped.map((k: { reason: string }) => k.reason).sort()).toEqual(['LANGKAH_BERUBAH', 'TIDAK_DITEMUKAN', 'USE_URUNGKAN_LAPORAN', 'USE_URUNGKAN_LAPORAN'].sort())
  expect(mixed.skipped.find((k: { reason: string }) => k.reason === 'LANGKAH_BERUBAH').message).toBe(changed)
  expect(mixed.skipped.find((k: { reason: string }) => k.reason === 'USE_URUNGKAN_LAPORAN').message).toBe(useLaporan)
  // Back to Lulus for the steps below
  expect(await (await luluskanIds([byLuluskan.profileId])).json()).toMatchObject({ changed: 1 })
  for (const s of [fromTraining, fromReturned, byLuluskan]) expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
  expect(await magangOf(thenCuti.profileId)).toMatchObject([{ laporanDriveId: expect.any(String) }])
  expect(fakeDrive.trashed).toEqual([])
  // The laporan after the Cuti is the latest step, so it is undone
  expect((await undoUpload(cutiFirst.profileId)).status).toBe(204)
  expect(await magangOf(cutiFirst.profileId)).toMatchObject([{ endedAs: 'kembali', laporanDriveId: null }])
  expect(await profileOf(cutiFirst.profileId)).toMatchObject({ status: 'in_house' })
  // Each step's own Urungkan works, in order: Urungkan lulus, then the nilai emptied, then Urungkan unggah laporan
  expect((await (await undoLulus(byLuluskan.profileId)).json()).changed).toBe(1)
  const kept = await undoUpload(byLuluskan.profileId)
  expect([kept.status, (await kept.json()).error]).toEqual([409, { code: 'NILAI_ADA', message: 'Nilai ujian laporan magangnya sudah diisi untuk laporan ini. Kosongkan nilainya dulu, lalu urungkan unggah laporan.' }])
  // One dosen's parts are enough to hold it
  for (const role of ['pembimbing', 'penguji_1'] as const) expect((await nilai(byLuluskan.profileId, { exam: 'ujian_laporan', role, scores: aspects(role, null) })).status).toBe(200)
  expect((await undoUpload(byLuluskan.profileId)).status).toBe(409)
  expect((await nilai(byLuluskan.profileId, { exam: 'ujian_laporan', role: 'penguji_2', scores: aspects('penguji_2', null) })).status).toBe(200)
  expect((await undoUpload(byLuluskan.profileId)).status).toBe(204)
  const m = firstRow(await magangOf(byLuluskan.profileId))
  expect(m).toMatchObject({ endedAs: 'kembali', laporanDriveId: null })
  // The penguji picked stay, ready for the right laporan
  expect(await db.select({ role: examGrades.role, materi: examGrades.scoreMateri }).from(examGrades).where(eq(examGrades.magangId, m.id)).orderBy(examGrades.role))
    .toEqual([{ role: 'penguji_1', materi: null }, { role: 'penguji_2', materi: null }])
}, 20_000) // Several students taken through the flow: under a whole-suite run it took over the 5 s default

test('every upload refusal happens before Drive', async () => {
  const cuti = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const never = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  // Training, then Cuti (the magang stopped as Berhenti), then In house again
  const stopped = await training({ nim: '24FBS1003' })
  for (const json of [{ status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-01' }, { status: 'in_house', statusSince: '2026-10-15' }]) {
    expect((await call(app, 'PATCH', `/api/students/${stopped.profileId}`, { cookie: await cookieFor(app), json })).status).toBe(200)
  }
  const moved = await training({ nim: '24FBS1004' })
  expect(await (await post('/api/magang/move', { target: { ids: [moved.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })).json()).toMatchObject({ changed: 1 })
  const naik = await returned({ nim: '24FBS1005' })
  expect((await post(`/api/students/${naik.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  // Training with no magang record (broken data): nothing to end
  const bare = await makeStudent({ nim: '24FBS1006', jurusan: 'FBS', level: 'd1', status: 'training' })
  // Back from the tempat magang on 20 Oct 2026: Tanggal kembali is for a Training student only, and is refused rather than dropped
  const back = await returned({ nim: '24FBS1007' })
  const big = new Uint8Array(11 * 1024 * 1024)
  big.set(PDF)
  const magangRequired = 'Mahasiswa ini belum magang, atau magangnya berhenti. Mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang.'
  const cases: [string, Parameters<typeof send>[1], number, string, string?][] = [
    [cuti.profileId, {}, 409, 'NOT_STUDYING', 'Statusnya Cuti. Ubah statusnya ke In house dulu, lalu unggah laporan akhir.'],
    [never.profileId, {}, 409, 'MAGANG_REQUIRED', magangRequired],
    [stopped.profileId, {}, 409, 'MAGANG_REQUIRED', magangRequired],
    [moved.profileId, { returnedOn: '2026-09-15' }, 400, 'BEFORE_MAGANG_START', 'Tempat magangnya sekarang, Hotel B, mulai 1 Okt 2026. Pilih tanggal pada atau setelahnya.'],
    [naik.profileId, {}, 409, 'NOT_STUDYING', 'Data program ini sudah Naik program. Unggah laporan akhir di data programnya yang baru.'],
    [bare.profileId, {}, 409, 'MAGANG_REQUIRED', 'Mahasiswa berstatus Magang ini tidak punya magang yang berjalan, jadi magangnya tidak bisa diakhiri dengan laporan akhir. Data magangnya perlu diperbaiki dulu.'],
    ['00000000-0000-4000-8000-000000000000', {}, 404, 'STUDENT_NOT_FOUND'],
    [moved.profileId, { file: new File([PNG], 'laporan.pdf') }, 415, 'FILE_TYPE_NOT_ALLOWED'],
    [moved.profileId, { file: new File([PNG], 'laporan.png') }, 415, 'FILE_TYPE_NOT_ALLOWED'],
    [moved.profileId, { file: new File([big], 'laporan.pdf') }, 413, 'FILE_TOO_LARGE'],
    [back.profileId, { returnedOn: '2026-10-21' }, 400, 'TANGGAL_KEMBALI_BUKAN_TRAINING', 'Kembali dari tempat magangnya sudah tercatat 20 Okt 2026. Kosongkan Tanggal kembali, lalu unggah lagi.'],
  ]
  for (const [id, o, status, code, message] of cases) {
    const res = await send(id, o)
    expect(res.status, code).toBe(status)
    expect((await res.json()).error, code).toMatchObject({ code, ...(message && { message }) })
  }
  // The preview gives the same answer for the student, before anything is picked
  for (const [id, , status, code, message] of cases.slice(0, 7).filter(([, o]) => !o?.returnedOn)) {
    const res = await preview(id)
    expect(res.status, code).toBe(status)
    expect((await res.json()).error, code).toMatchObject({ code, ...(message && { message }) })
  }
  // The form takes only its own fields, like every request body
  const extra = new FormData()
  extra.set('studentProfileId', moved.profileId)
  extra.set('file', pdf())
  extra.set('supervisorId', moved.profileId)
  const strict = await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body: extra })
  expect([strict.status, (await strict.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  expect(fakeDrive.uploads).toEqual([])
  expect(await db.select().from(wisudaRecords)).toEqual([])
  expect(await db.select().from(magang).where(sql`${magang.laporanDriveId} is not null`)).toEqual([])
  expect(defined(await profileOf(moved.profileId)).status).toBe('training')
})

test('the preview says what will happen', async () => {
  await makeRound(OPEN)
  const back = await returned({ nim: '24FBS1001' })
  const inMagang = await training({ nim: '24FBS1002', totalFee: 20_000_000, outstandingBalance: 1_500_000 })
  const revised = await returned({ nim: '24FBS1003' })
  const graduate = await returned({ nim: '24FBS1004' })
  for (const s of [revised, graduate]) expect((await send(s.profileId)).status).toBe(200)
  await lulusNow(graduate.profileId)
  const body = async (id: string) => (await preview(id)).json()
  expect(await body(back.profileId)).toEqual({ outcome: 'diterima', needsReturnDate: false })
  expect(await body(inMagang.profileId)).toEqual({ outcome: 'diterima', needsReturnDate: true })
  // A laporan already in (a revised one after its tugas akhir failed) and a Lulus student's: the file is replaced
  expect(await body(revised.profileId)).toEqual({ outcome: 'ganti_file', needsReturnDate: false })
  expect(await body(graduate.profileId)).toEqual({ outcome: 'ganti_file', needsReturnDate: false })
  // Nothing was written or sent
  expect(fakeDrive.uploads).toHaveLength(2)
  expect(defined(await profileOf(back.profileId)).status).toBe('in_house')
  expect(defined(await profileOf(inMagang.profileId)).status).toBe('training')
})

// Ported from graduation-candidates.test.ts (the upload and Urungkan lulus moved here)

test('uploading again replaces the laporan: file only, and the day it came in stays', async () => {
  await makeRound(OPEN)
  const s = await returned({ nim: '24FBS1001' })
  const actor = await staffActor()
  const came = new Date('2026-10-25T03:00:00Z')
  expect(await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor, came)).toEqual({ outcome: 'diterima' })
  expect(await magangOf(s.profileId)).toMatchObject([{ laporanReceivedOn: '2026-10-25', laporanReceivedAt: came }])
  // A revised laporan, after its tugas akhir failed: the nilai stays until the penguji gives the new one
  await passNilai(s.profileId)
  expect(await uploadLaporan({ studentProfileId: s.profileId, file: pdf('revisi.pdf') }, actor)).toEqual({ outcome: 'ganti_file' })
  expect(await magangOf(s.profileId)).toMatchObject([{ laporanDriveId: 'drive-2', laporanReceivedOn: '2026-10-25', laporanReceivedAt: came }])
  expect(await db.select({ part: sql<string>`coalesce(${examGrades.scoreKetepatan}, ${examGrades.scoreMateri})` }).from(examGrades)).toEqual([{ part: '80.00' }, { part: '80.00' }, { part: '80.00' }])
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  // The old file goes to the Drive trash once the new one is saved
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.laporan_uploaded')).orderBy(auditLogs.id)
  expect(logs.map((l) => (l.after as { outcome: string }).outcome)).toEqual(['diterima', 'ganti_file'])
  expect(defined(logs[1]).before).toMatchObject({ laporanDriveId: 'drive-1' })

  // From Training, a new file replaces the old one too, keeping the day the laporan came in and the Kembali it recorded
  const w = await training({ nim: '24FBS1002', totalFee: 20_000_000, outstandingBalance: 1_000 })
  await uploadLaporan({ studentProfileId: w.profileId, file: pdf() }, actor, new Date('2026-10-26T03:00:00Z'))
  expect(await uploadLaporan({ studentProfileId: w.profileId, file: pdf() }, actor)).toEqual({ outcome: 'ganti_file' })
  expect(await magangOf(w.profileId)).toMatchObject([{ laporanDriveId: 'drive-4', laporanReceivedOn: '2026-10-26', laporanReceivedAt: new Date('2026-10-26T03:00:00Z'), endedOn: '2026-10-26' }])
  expect(fakeDrive.trashed).toEqual(['drive-1', 'drive-3'])
})

test('a graduate\'s laporan can be replaced after the gelombang closed: only the file changes', async () => {
  const closed = await makeRound({ name: 'Gelombang 2 · 2026', ...passed() })
  const s = await returned({ nim: '24FBS1001' })
  expect((await send(s.profileId)).status).toBe(200)
  await lulusNow(s.profileId)
  const c = await candidateOf(s.profileId)
  expect((await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [c.id] })).status).toBe(200)
  expect((await closeAllHadir(app, await cookieFor(app), closed.id)).status).toBe(200)
  expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'ganti_file' })
  expect(await candidateOf(s.profileId)).toMatchObject({ word: 'sudah_diwisuda', roundId: null })
  expect(await magangOf(s.profileId)).toMatchObject([{ laporanDriveId: 'drive-2' }])
  expect(fakeDrive.trashed).toEqual(['drive-1'])
})

test('when Drive fails or is not set up, nothing is saved', async () => {
  const s = await training({ nim: '24FBS1001' })
  fakeDrive.fail = 'unavailable'
  const down = await send(s.profileId)
  expect([down.status, (await down.json()).error.code]).toEqual([502, 'DRIVE_UNAVAILABLE'])
  fakeDrive.fail = 'not_configured'
  const unset = await send(s.profileId)
  expect([unset.status, (await unset.json()).error.code]).toEqual([503, 'DRIVE_NOT_CONFIGURED'])
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: null, laporanDriveId: null }])
  expect(defined(await profileOf(s.profileId)).status).toBe('training')
})

test('when two uploads for one student overlap, the later save wins and the earlier file is trashed', async () => {
  const s = await returned({ nim: '24FBS1001' })
  const m = firstRow(await magangOf(s.profileId))
  fakeDrive.onUpload = async () => {
    await ownerDb.update(magang).set({ laporanDriveId: 'other', laporanName: 'x.pdf', laporanReceivedOn: today(), laporanReceivedAt: new Date() }).where(eq(magang.id, m.id))
  }
  expect((await send(s.profileId)).status).toBe(200)
  expect(fakeDrive.trashed).toEqual(['other'])
  expect(await magangOf(s.profileId)).toMatchObject([{ laporanDriveId: 'drive-1' }])
  expect(defined(await profileOf(s.profileId)).status).toBe('in_house')
})

test('placing a new graduate waits while a gelombang is being opened or closed', async () => {
  await makeRound(OPEN)
  const s = await returned({ nim: '24FBS1001' })
  const actor = await staffActor()
  let done = false
  let upload!: Promise<void>
  // Holds the same lock createRound and closeRound take
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('graduation_rounds'))`)
    upload = uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor).then(() => {
      done = true
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
  })
  await upload
  expect(done).toBe(true)
})

// The same refusals again after the lock: the first look passed, then the student changed while the file went to Drive
test('a magang that ends, or a place that begins after the return day, while the laporan goes to Drive is refused and the file is trashed', async () => {
  const actor = await staffActor()
  const uploadOn = new Date('2026-04-15T03:00:00Z')
  const ended = await imported({ nim: '24FBS1001' })
  fakeDrive.onUpload = async () => { await ownerDb.update(magang).set({ endedOn: '2026-03-01', endedAs: 'berhenti' }).where(eq(magang.studentProfileId, ended.profileId)) }
  await expect(uploadLaporan({ studentProfileId: ended.profileId, file: pdf() }, actor, uploadOn)).rejects.toMatchObject({ status: 409, code: 'MAGANG_REQUIRED' })
  const moved = await imported({ nim: '24FBS1002' })
  const m = firstRow(await magangOf(moved.profileId))
  const later = await makePartner('Hotel B')
  fakeDrive.onUpload = async () => { await ownerDb.insert(magangPlaces).values({ magangId: m.id, partnerId: later.id, startedOn: '2026-04-20' }) }
  await expect(uploadLaporan({ studentProfileId: moved.profileId, file: pdf() }, actor, uploadOn)).rejects.toMatchObject({ status: 400, code: 'BEFORE_MAGANG_START' })
  expect(fakeDrive.trashed).toEqual(['drive-1', 'drive-2'])
  expect(await db.select().from(wisudaRecords)).toEqual([])
  for (const s of [ended, moved]) expect(defined(await profileOf(s.profileId)).status).toBe('training')
})

test('a student set to Cuti during the upload is refused and the file is trashed', async () => {
  const s = await returned({ nim: '24FBS1001' })
  fakeDrive.onUpload = async () => { await ownerDb.transaction((tx) => addStep(tx, s.profileId, { status: 'cuti', startedOn: today(), reason: 'Sakit' })) }
  const res = await send(s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NOT_STUDYING')
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  expect(await magangOf(s.profileId)).toMatchObject([{ laporanDriveId: null }])
})

test('Urungkan unggah laporan still answers 204 when Drive cannot be had to trash the laporan', async () => {
  const s = await training({ nim: '24FBS1001' })
  expect((await send(s.profileId)).status).toBe(200)
  fakeDrive.notSetUp = true
  expect((await undoUpload(s.profileId)).status).toBe(204)
  expect(defined(await profileOf(s.profileId)).status).toBe('training')
})

test('Urungkan unggah laporan reopens the magang under its dosen pembimbing only while active, and under a replacement otherwise', async () => {
  const dosen = await makeDosen({ name: 'Pak Budi' })
  const s = await imported({ nim: '24FBS1001', statusSince: undefined })
  await db.update(magang).set({ supervisorId: dosen.id }).where(eq(magang.studentProfileId, s.profileId))
  expect((await send(s.profileId)).status).toBe(200)
  await asOldUploadLulus(s.profileId)
  await db.update(users).set({ isActive: false }).where(eq(users.id, dosen.id))
  // Without a replacement: refused, naming the dosen, as Urungkan kembali does
  const gone = await undoUpload(s.profileId)
  expect(gone.status).toBe(409)
  expect((await gone.json()).error).toEqual({ code: 'PEMBIMBING_TIDAK_AKTIF', message: 'Dosen pembimbingnya, Pak Budi, sudah tidak aktif. Pilih dosen pembimbing pengganti, lalu urungkan lagi.' })
  expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
  expect(fakeDrive.trashed).toEqual([])
  // A replacement who is no dosen is refused before anything changes
  const notDosen = await createUser({ roles: ['staf_akademik'], name: 'Bu Staf' })
  const wrong = await post('/api/magang/laporan/undo', { studentProfileId: s.profileId, supervisorId: notDosen.id })
  expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
  // Nor one who is a penguji of its ujian laporan magang (picked before the Lulus; written straight here, as a Lulus locks the nilai)
  const penguji = await makeDosen({ name: 'Pak Uji' })
  const { id: magangId } = firstRow(await magangOf(s.profileId))
  await db.insert(examGrades).values({ exam: 'ujian_laporan', magangId, role: 'penguji_1', dosenId: penguji.id })
  const clash = await post('/api/magang/laporan/undo', { studentProfileId: s.profileId, supervisorId: penguji.id })
  // SAK-84: a Lulus locks the nilai, so Isi nilai can't change the penguji: the only step is another dosen
  expect([clash.status, (await clash.json()).error]).toEqual([409, { code: 'DOSEN_SAMA', message: 'Dosen ini sudah menjadi Penguji 1 ujian laporan magang. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain.' }])
  expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
  // With an active dosen: Training again under them, from the unknown Sejak it had; the audit row keeps both dosen
  const sari = await makeDosen({ name: 'Bu Sari' })
  expect((await post('/api/magang/laporan/undo', { studentProfileId: s.profileId, supervisorId: sari.id })).status).toBe(204)
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'training', statusSince: null })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: null, laporanDriveId: null, supervisorId: sari.id }])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.laporan_undone')))
  expect([log.before, log.after]).toMatchObject([{ supervisorId: dosen.id }, { supervisorId: sari.id }])
  // Urungkan lulus never reopens a magang, so its body takes no dosen
  const strict = await post('/api/magang/lulus/undo', { ids: [s.profileId], supervisorId: sari.id })
  expect([strict.status, (await strict.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
})

test('Urungkan unggah laporan is refused when the person already studies another program', async () => {
  const d1 = await training({ nim: '24FBS1001' })
  expect((await send(d1.profileId)).status).toBe(200)
  await asOldUploadLulus(d1.profileId)
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  const res = await undoUpload(d1.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('ANOTHER_PROFILE_ACTIVE')
  expect(defined(await profileOf(d1.profileId)).status).toBe('lulus')
  expect(fakeDrive.trashed).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.laporan_undone'))).toEqual([])
})

// (a) The magang to reopen is the one the removed Lulus period names, never "the latest by created_at"
test('Urungkan unggah laporan reopens the magang its Lulus period names, and says so plainly when that link is missing', async () => {
  // A Lulus the upload made before 2026-11-28 on the return day itself: one Lulus period straight after Training, naming the magang
  const s = await training({ nim: '24FBS1001' })
  await makeDosen()
  await makeDosen() // the seed's two penguji, besides the supervisor
  await seedGraduate(db, { profileId: s.profileId, uploadedOn: today(), laporanName: 'Laporan.pdf' })
  await db.delete(examGrades) // an upload-made Lulus has no nilai on it, or Urungkan would stop at NILAI_ADA
  await db.update(wisudaRecords).set({ lulusVia: 'unggah' }).where(eq(wisudaRecords.studentProfileId, s.profileId))
  const m = firstRow(await magangOf(s.profileId))
  expect((await periods(s.profileId))[0]).toEqual({ status: 'lulus', startedOn: today(), magangId: m.id })
  // Broken by hand: the Lulus period no longer names its magang
  await ownerDb.update(statusPeriods).set({ magangId: null }).where(and(eq(statusPeriods.studentProfileId, s.profileId), eq(statusPeriods.status, 'lulus')))
  const err = await undoLaporan({ studentProfileId: s.profileId }, await staffActor()).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(Error)
  expect(err).not.toBeInstanceOf(TypeError)
  expect((err as Error).message).toBe(`entry ${s.profileId}: the Lulus period above Training names no magang to reopen`)
  expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
  expect(fakeDrive.trashed).toEqual([])
})

// (b) The day the upload and Luluskan are given is their "today", even one the real clock hasn't reached
test('the upload and Luluskan take the given day, even one after today', async () => {
  const actor = await staffActor()
  const s = await training({ nim: '24FBS1001' })
  expect(await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor, new Date('2027-01-10T03:00:00Z'))).toEqual({ outcome: 'diterima' })
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2027-01-10' })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: '2027-01-10', laporanReceivedOn: '2027-01-10' }])
  await passNilai(s.profileId)
  expect(await luluskan({ ids: [s.profileId] }, actor, new Date('2027-01-11T03:00:00Z'))).toMatchObject({ changed: 1 })
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'lulus', statusSince: '2027-01-11' })
})

// The seeds and the practice copy can't reach Drive, so they make graduates with seedGraduate; it must leave what the upload leaves
test('a graduate made by seedGraduate looks like one made by the laporan, the nilai and Luluskan on the same day', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-04-30' })
  const actor = await staffActor()
  const uploaded = await imported({ nim: '24FBS1001' })
  const seeded = await imported({ nim: '24FBS1002' })
  const day = new Date('2026-04-01T03:00:00Z')
  await uploadLaporan({ studentProfileId: uploaded.profileId, file: pdf() }, actor, day)
  await passNilai(uploaded.profileId)
  expect(await luluskan({ ids: [uploaded.profileId] }, actor, day)).toMatchObject({ changed: 1 })
  await seedGraduate(db, { profileId: seeded.profileId, uploadedOn: '2026-04-01', round: { id: round.id, registrationClosesOn: '2026-04-30' }, laporanName: 'Laporan.pdf' })
  const shape = async (profileId: string) => {
    const c = await candidateOf(profileId)
    const m = firstRow(await magangOf(profileId))
    return {
      candidate: { word: c.word, roundId: c.roundId, feePaidAt: c.feePaidAt, lulusVia: c.lulusVia },
      // The seed makes Lulus begin on the Kembali (no In house day between), which only a same-day upload made before
      lulus: defined((await periods(profileId))[0]).startedOn,
      magang: { endedOn: m.endedOn, endedAs: m.endedAs, endedByLaporan: m.endedByLaporan, laporanReceivedOn: m.laporanReceivedOn, passed: Number(defined((await db.select({ a: examAverageSql('ujian_laporan', magang.id) }).from(magang).where(eq(magang.id, m.id)))[0]).a) > 0 },
    }
  }
  expect(await shape(uploaded.profileId)).toEqual({
    candidate: { word: 'belum_bayar', roundId: round.id, feePaidAt: null, lulusVia: 'luluskan' },
    lulus: '2026-04-01',
    magang: { endedOn: '2026-04-01', endedAs: 'kembali', endedByLaporan: true, laporanReceivedOn: '2026-04-01', passed: true },
  })
  expect(await shape(seeded.profileId)).toEqual(await shape(uploaded.profileId))
  expect(await checkData(ownerDb).then((r) => r.filter((x) => x.status === 'broken').map((x) => x.name))).toEqual([])
})

test('Luluskan reads kasir first, and an overpaid student is lunas', async () => {
  const s = await returned({ nim: '24FBS1001', totalFee: 20_000_000, outstandingBalance: 1_000 })
  expect((await send(s.profileId)).status).toBe(200)
  await passNilai(s.profileId)
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: '24FBS1001', name: 'Ayu', totalFee: 20_000_000, paidAmount: 20_500_000 }]
  expect(await (await luluskanIds([s.profileId])).json()).toMatchObject({ changed: 1 })
  expect(defined(await profileOf(s.profileId)).status).toBe('lulus')
})

// The Kembali day stays on or before the day the laporan came in (magang_laporan_after_end), so Perbaiki says so first
test('Perbaiki can\'t move the Kembali day past the day the laporan came in', async () => {
  const s = await returned({ nim: '24FBS1001', totalFee: 20_000_000, outstandingBalance: 1_000 })
  await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, await staffActor(), new Date('2026-10-25T03:00:00Z'))
  const m = firstRow(await magangOf(s.profileId))
  const fix = async (endedOn: string) => call(app, 'PATCH', `/api/magang/${m.id}`, { cookie: await cookieFor(app), json: { endedOn } })
  const late = await fix('2026-10-30')
  expect(late.status).toBe(400)
  expect((await late.json()).error).toEqual({ code: 'LAPORAN_BEFORE_END', message: 'Laporan akhirnya diterima 25 Okt 2026. Pilih tanggal kembali pada atau sebelum itu.' })
  expect((await fix('2026-10-22')).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: '2026-10-22', laporanReceivedOn: '2026-10-25' }])
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-22' })
})

// Total bayar belum diisi: kasir has no figure to measure biaya kuliah by, so it is not lunas
test('with no Total bayar at kasir the upload waits for lunas and Luluskan skips the student, saying the Total bayar is not filled in', async () => {
  const s = await returned({ nim: '24FBS1001', name: 'Ayu', totalFee: null })
  const res = await send(s.profileId)
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await res.json()).toEqual({ outcome: 'diterima' })
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'in_house' })
  await passNilai(s.profileId)
  const pressed = await luluskanIds([s.profileId])
  expect(await pressed.json()).toMatchObject({ changed: 0, skipped: [{ id: s.profileId, nim: '24FBS1001', name: 'Ayu', reason: 'BIAYA_KULIAH_BELUM_LUNAS',
    message: 'Biaya kuliah belum lunas (Total bayar belum diisi di kasir). Centang Lunas, dikonfirmasi keuangan di halaman mahasiswanya setelah keuangan mengonfirmasi, lalu luluskan.' }] })
})

// Lunas, dikonfirmasi keuangan (SAK-111): while kasir has no Total bayar, Staf Akademik's tick stands in for it
test('with no Total bayar at kasir, an entry ticked Lunas, dikonfirmasi keuangan is made Lulus; with a Total bayar not paid, the tick no longer counts', async () => {
  const a = await returned({ nim: '24FBS1001', name: 'Ayu', totalFee: null })
  const b = await returned({ nim: '24FBS1002', name: 'Budi', totalFee: null })
  for (const s of [a, b]) {
    expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passNilai(s.profileId)
    expect((await call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: await cookieFor(app), json: { confirmed: true } })).status).toBe(200)
  }
  await db.update(students).set({ totalFee: 20_000_000, paidAmount: 19_000_000 }).where(eq(students.nim, '24FBS1002'))
  expect(await (await luluskanIds([a.profileId, b.profileId])).json()).toMatchObject({
    changed: 1, changedIds: [a.profileId],
    skipped: [{ id: b.profileId, reason: 'BIAYA_KULIAH_BELUM_LUNAS', message: 'Biaya kuliah belum lunas (sisa Rp 1.000.000). Luluskan setelah kasir mencatat lunas.' }],
  })
  expect(await profileOf(a.profileId)).toMatchObject({ status: 'lulus' })
})

test('a laporan for a student who is Keluar is refused before the file goes to Drive, saying what to do', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'keluar', statusSince: '2026-08-01' })
  const res = await send(s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'NOT_STUDYING', message: 'Statusnya Keluar. Ubah statusnya ke In house dulu, lalu unggah laporan akhir.' })
  expect(fakeDrive.uploads).toEqual([])
})

test('a Tanggal kembali sent for a Lulus student is refused naming the Kembali already recorded, and nothing is uploaded', async () => {
  const s = await returned({ nim: '24FBS1001', totalFee: 20_000_000 })
  expect((await send(s.profileId)).status).toBe(200)
  await lulusNow(s.profileId)
  expect(await profileOf(s.profileId)).toMatchObject({ status: 'lulus' })
  const res = await send(s.profileId, { returnedOn: '2026-10-25' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'TANGGAL_KEMBALI_BUKAN_TRAINING', message: 'Kembali dari tempat magangnya sudah tercatat 20 Okt 2026. Kosongkan Tanggal kembali, lalu unggah lagi.' })
  expect(fakeDrive.uploads).toHaveLength(1)
})

// Lulus ends the kelas membership (the owner, 2026-11-27); each Urungkan opens it again while the kelas still fits
test('Lulus, by Luluskan or by an old upload, leaves the kelas; each Urungkan puts the student back in it', async () => {
  await makeRound(OPEN)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, code: 'FBS-26A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const a = await returned({ nim: '26FBS1001', cohortId: kelas.id })
  const b = await returned({ nim: '26FBS1002', cohortId: kelas.id })
  const c = await returned({ nim: '26FBS1003', cohortId: kelas.id })
  expect((await post('/api/class-offerings/generate', { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] })).status).toBe(200)
  const kelasOf = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()) as { cohort: { id: string } | null; leftCohort?: { id: string } | null }
  const broken = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)

  for (const s of [a, b, c]) expect((await send(s.profileId)).status).toBe(200)
  await asOldUploadLulus(a.profileId)
  await lulusNow(b.profileId)
  await lulusNow(c.profileId)
  for (const s of [a, b, c]) expect(await kelasOf(s.profileId)).toMatchObject({ cohort: null, leftCohort: { id: kelas.id } })
  expect(await broken()).toEqual([])

  expect((await undoUpload(a.profileId)).status).toBe(204)
  expect((await undoLulus(b.profileId)).status).toBe(200)
  for (const s of [a, b]) expect((await kelasOf(s.profileId)).cohort?.id).toBe(kelas.id)
  expect(await broken()).toEqual([])

  // Tahun masuk corrected after Lulus: the kelas no longer fits, so the Urungkan leaves them without one, and out of its class
  expect((await call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: await cookieFor(app), json: { intakeYear: 2025, angkatan: 25 } })).status).toBe(200)
  expect((await undoLulus(c.profileId)).status).toBe(200)
  expect((await kelasOf(c.profileId)).cohort).toBeNull()
  expect(await broken()).toEqual([])
})

// Nilai mata kuliah: Luluskan needs a passed final in every mata kuliah the student took in the system
// Back with the laporan in, the nilai ujian laporan magang passed and lunas: ready for Luluskan but for the mata kuliah
async function ready(nim: string) {
  const s = await returned({ nim })
  expect((await send(s.profileId)).status).toBe(200)
  await passNilai(s.profileId)
  return s
}
const skippedBy = async (ids: string[]) => {
  const res = await (await luluskanIds(ids)).json() as { changedIds: string[]; skipped: { id: string; reason: string; message: string }[] }
  // By message, which names the courses: the order students come in is not the point
  return { changedIds: res.changedIds, skipped: res.skipped.map((x) => [x.id, x.reason, x.message]).sort((x, y) => defined(x[2]).localeCompare(defined(y[2]))) }
}
const pastTerm = (academicYear: number, kind: 'ganjil' | 'genap') => makeTerm({ academicYear, kind, closed: true })

test('luluskan skips a student with a missing course nilai and names it', async () => {
  fakeKasir.configured = false
  const term = await pastTerm(2026, 'ganjil')
  const a = await ready('24FBS1001')
  await tookCourse(a.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: null })
  await tookCourse(a.profileId, { courseId: (await makeCourse('MK102')).id, termId: term.id, score: 80 })
  // One component still empty is belum lengkap too
  const partial = await tookCourse(a.profileId, { courseId: (await makeCourse('MK103')).id, termId: term.id, score: 80 })
  await db.execute(sql`update enrollments set score_ujian = null where id = ${partial.enrollmentId}`)
  // At most five are named, by code, then how many more
  const b = await ready('24FBS1002')
  for (const code of ['MK207', 'MK201', 'MK206', 'MK202', 'MK205', 'MK203', 'MK204']) await tookCourse(b.profileId, { courseId: (await makeCourse(code)).id, termId: term.id, score: code === 'MK203' ? 0 : null })
  expect(await skippedBy([a.profileId, b.profileId])).toEqual({ changedIds: [], skipped: [
    [a.profileId, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (belum lengkap), MK103 Mata Kuliah MK103 (belum lengkap). Isi atau perbaiki nilainya dulu, lalu luluskan.'],
    [b.profileId, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK201 Mata Kuliah MK201 (belum lengkap), MK202 Mata Kuliah MK202 (belum lengkap), MK203 Mata Kuliah MK203 (0), MK204 Mata Kuliah MK204 (belum lengkap), MK205 Mata Kuliah MK205 (belum lengkap) dan 2 lainnya. Isi atau perbaiki nilainya dulu, lalu luluskan.'],
  ] })
  expect(await profileOf(a.profileId)).toMatchObject({ status: 'in_house' })
})

test('luluskan skips a final of 0', async () => {
  fakeKasir.configured = false
  const term = await pastTerm(2026, 'ganjil')
  const zero = await ready('24FBS1001')
  await tookCourse(zero.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: 0 })
  // The nilai ujian laporan magang and tugas akhir come first, biaya kuliah after
  const owes = await ready('24FBS1002')
  await db.update(students).set({ totalFee: 1_000, paidAmount: 0 }).where(eq(students.id, owes.studentId))
  await tookCourse(owes.profileId, { courseId: (await makeCourse('MK102')).id, termId: term.id, score: 0 })
  // A final of 0.5 passes: above 0, never a fixed pass mark
  const low = await ready('24FBS1003')
  await tookCourse(low.profileId, { courseId: (await makeCourse('MK103')).id, termId: term.id, score: 0.5 })
  const res = await skippedBy([zero.profileId, owes.profileId, low.profileId])
  expect(res.changedIds).toEqual([low.profileId])
  expect(res.skipped).toEqual([
    [zero.profileId, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.'],
    [owes.profileId, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK102 Mata Kuliah MK102 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.'],
  ])
})

test('latest retake counts', async () => {
  fakeKasir.configured = false
  const [genap25, ganjil26, genap26] = [await pastTerm(2025, 'genap'), await pastTerm(2026, 'ganjil'), await pastTerm(2026, 'genap')]
  const course = (await makeCourse('MK101')).id
  // 0 in Ganjil, 40 in a later Genap: passes
  const retook = await ready('24FBS1001')
  await tookCourse(retook.profileId, { courseId: course, termId: genap26.id, score: 40 })
  await tookCourse(retook.profileId, { courseId: course, termId: ganjil26.id, score: 0 })
  // 80 in Genap 2025, 0 in Ganjil 2026: the year comes before the kind, so the 0 is the latest
  const fell = await ready('24FBS1002')
  await tookCourse(fell.profileId, { courseId: course, termId: genap25.id, score: 80 })
  await tookCourse(fell.profileId, { courseId: course, termId: ganjil26.id, score: 0 })
  const res = await skippedBy([retook.profileId, fell.profileId])
  expect(res.changedIds).toEqual([retook.profileId])
  expect(res.skipped).toEqual([[fell.profileId, 'NILAI_MATA_KULIAH', expect.stringContaining('MK101 Mata Kuliah MK101 (0).')]])
})

test('removed and cancelled enrollments don\'t count', async () => {
  fakeKasir.configured = false
  const term = await pastTerm(2026, 'ganjil')
  const later = await pastTerm(2026, 'genap')
  const gone = await ready('24FBS1001')
  for (const [code, left] of [['MK101', 'removed'], ['MK102', 'cancelled'], ['MK103', 'moved']] as const) await tookCourse(gone.profileId, { courseId: (await makeCourse(code)).id, termId: term.id, score: null, left })
  // A later class of a course passed earlier, then taken out by hand: the earlier pass is the latest counted
  const mk104 = (await makeCourse('MK104')).id
  await tookCourse(gone.profileId, { courseId: mk104, termId: term.id, score: 70 })
  await tookCourse(gone.profileId, { courseId: mk104, termId: later.id, score: 0, left: 'removed' })
  // Left In house mid-term (magang, Cuti) still counts: on the sheet, marked, and can be graded
  const left = await ready('24FBS1002')
  await tookCourse(left.profileId, { courseId: (await makeCourse('MK105')).id, termId: term.id, score: null, left: 'status' })
  const res = await skippedBy([gone.profileId, left.profileId])
  expect(res.changedIds).toEqual([gone.profileId])
  expect(res.skipped).toEqual([[left.profileId, 'NILAI_MATA_KULIAH', expect.stringContaining('MK105 Mata Kuliah MK105 (belum lengkap).')]])
})

// The D2 entry Lanjut program made from this In house D1 one (which becomes Naik program), magang done and laporan in, ready for Luluskan
async function upgraded(d1: { profileId: string }) {
  expect((await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  const d2 = firstRow(await db.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, d1.profileId)))
  expect((await (await post('/api/magang/start', { target: { ids: [d2.id] }, ...(await placement()), since: today() })).json()).changed).toBe(1)
  await kembali(d2.id, today())
  expect((await send(d2.id)).status).toBe(200)
  await passNilai(d2.id)
  return d2.id
}

test('upgrader\'s D1 course at 0 blocks D2 Lulus', async () => {
  fakeKasir.configured = false
  const [d1Term, d2Term] = [await pastTerm(2026, 'ganjil'), await pastTerm(2026, 'genap')]
  // Lanjut program from an entry with classes needs a running semester (its classes from then on follow the new kelas)
  await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const course = (await makeCourse('MK101')).id
  const d1 = await returned({ nim: '24FBS1001' })
  await tookCourse(d1.profileId, { courseId: course, termId: d1Term.id, score: 0 })
  const d2 = await upgraded(d1)
  expect(await skippedBy([d2])).toEqual({ changedIds: [], skipped: [[d2, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.']] })
  // Retaken in D2 and passed: the latest counts across the chain
  await tookCourse(d2, { courseId: course, termId: d2Term.id, score: 60 })
  expect((await skippedBy([d2])).changedIds).toEqual([d2])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// Lanjut program before Tutup semester: the D1 class of the open semester stays on its sheet, marked, and counts for D2
test('Lanjut program in the open semester keeps the D1 class on its sheet and its 0 blocks D2 Lulus', async () => {
  fakeKasir.configured = false
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, code: 'FBS-26A' })
  const d1 = await returned({ nim: '24FBS1001', cohortId: kelas.id })
  const row = await tookCourse(d1.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: 0, cohortId: kelas.id })
  const d2 = await upgraded(d1)
  expect(defined((await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.id, row.enrollmentId)))[0]).leftReason).toBe('status')
  const sheet = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}/nilai`, { cookie: await cookieFor(app) })).json()
  expect(sheet.rows).toMatchObject([{ enrollmentId: row.enrollmentId, left: true }])
  expect(await skippedBy([d2])).toEqual({ changedIds: [], skipped: [[d2, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.']] })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// Pulihkan holds what happened while the class was cancelled as if it had run: Lanjut left it by status, kept and counted
test('a class cancelled, then Lanjut program, then Pulihkan: the D1 row comes back on its sheet and its 0 blocks D2 Lulus', async () => {
  fakeKasir.configured = false
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, code: 'FBS-26A' })
  const d1 = await returned({ nim: '24FBS1001', cohortId: kelas.id })
  const row = await tookCourse(d1.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: 0, cohortId: kelas.id })
  expect((await post(`/api/class-offerings/${row.offeringId}/cancel`, undefined)).status).toBe(200)
  const d2 = await upgraded(d1)
  expect((await post(`/api/class-offerings/${row.offeringId}/restore`, undefined)).status).toBe(200)
  expect(defined((await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.id, row.enrollmentId)))[0]).leftReason).toBe('status')
  expect((await skippedBy([d2])).skipped).toEqual([[d2, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.']])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// A semester prepared and then skipped never started: Mulai of a later one drops its unscored rows instead of closing them
// into history, where they would count for Luluskan with no nilai that can ever be written
test('Mulai of a later semester drops the unscored rows of a skipped semester, so they do not block Luluskan', async () => {
  fakeKasir.configured = false
  const skipped = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const s = await ready('24FBS1001')
  const prepared = await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: skipped.id, score: null })
  expect((await post(`/api/terms/${next.id}/activate`, undefined)).status).toBe(200)
  expect(await db.select().from(enrollments).where(eq(enrollments.id, prepared.enrollmentId))).toEqual([])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.activated')))
  expect(log.after).toMatchObject({ classesDropped: 1 })
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
})

test('D1 Lulus is not blocked by later D2 classes', async () => {
  fakeKasir.configured = false
  const [d1Term, d2Term] = [await pastTerm(2026, 'ganjil'), await pastTerm(2027, 'ganjil')]
  const [mk1, mk2] = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  const d1 = await ready('24FBS1001')
  await tookCourse(d1.profileId, { courseId: mk1, termId: d1Term.id, score: 80 })
  expect((await skippedBy([d1.profileId])).changedIds).toEqual([d1.profileId])
  expect((await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  const d2 = firstRow(await db.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, d1.profileId)))
  // D2 takes the same course again and another one, no nilai yet: D1's Lulus stands on D1's own classes only
  await tookCourse(d2.id, { courseId: mk1, termId: d2Term.id, score: null })
  await tookCourse(d2.id, { courseId: mk2, termId: d2Term.id, score: null })
  expect(await db.transaction((tx) => courseGaps(tx, d1.profileId))).toEqual([])
  // D1's passed MK101 still counts for D2 until D2's row of it has a nilai; MK102 is missing
  expect(await db.transaction((tx) => courseGaps(tx, d2.id))).toEqual([{ code: 'MK102', name: 'Mata Kuliah MK102', final: null }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('a student with no classes is not blocked by courses', async () => {
  fakeKasir.configured = false
  const s = await ready('24FBS1001')
  expect(await courseGaps(db, s.profileId)).toEqual([])
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
})

// A semester not started yet takes no nilai, so its rows don't count; Lulus drops them (students/classes.ts leaveClasses)
test('a row in a semester not started yet does not block Luluskan and goes with the Lulus', async () => {
  fakeKasir.configured = false
  await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const prepared = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const s = await ready('24FBS1001')
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: (await pastTerm(2026, 'genap')).id, score: 80 })
  const later = await tookCourse(s.profileId, { courseId: (await makeCourse('MK201')).id, termId: prepared.id, score: null })
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
  expect(await db.select().from(enrollments).where(eq(enrollments.id, later.enrollmentId))).toEqual([])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('a row in a semester not started yet is not named when Luluskan skips', async () => {
  fakeKasir.configured = false
  const s = await ready('24FBS1001')
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: (await pastTerm(2026, 'genap')).id, score: 0 })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK201')).id, termId: (await makeTerm({ academicYear: 2027, kind: 'ganjil' })).id, score: null })
  expect(await skippedBy([s.profileId])).toEqual({ changedIds: [], skipped: [
    [s.profileId, 'NILAI_MATA_KULIAH', 'Nilai mata kuliah belum lengkap atau tidak lulus: MK101 Mata Kuliah MK101 (0). Isi atau perbaiki nilainya dulu, lalu luluskan.'],
  ] })
})

// Lulus drops the entry's rows in every semester not started yet, also while no semester is active: they can never take
// nilai, and Mulai of that semester would otherwise mark them left and counted (decided 2026-11-29)
test('with no semester active, Lulus drops a not-started semester\'s row, and Mulai of that semester keeps every rule', async () => {
  fakeKasir.configured = false
  const s = await ready('24FBS1001')
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const row = await tookCourse(s.profileId, { courseId: (await makeCourse('MK201')).id, termId: term.id, score: null })
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
  expect(await db.select().from(enrollments).where(eq(enrollments.id, row.enrollmentId))).toEqual([])
  expect((await post(`/api/terms/${term.id}/activate`, undefined)).status).toBe(200)
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('Urungkan lulus brings the student back into the kelas\'s classes, this semester\'s and the prepared one\'s', async () => {
  fakeKasir.configured = false
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, code: 'FBS-26A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  await makePackage({ level: 'd1', semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const s = await returned({ nim: '26FBS1001', cohortId: kelas.id })
  expect((await send(s.profileId)).status).toBe(200)
  for (const [termId, semester] of [[now.id, 1], [next.id, 2]] as const) expect((await post('/api/class-offerings/generate', { termId, cohorts: [{ cohortId: kelas.id, semester }] })).status).toBe(200)
  // Semester 2 of the kurikulum taken already (a past class), so Luluskan's kurikulum check passes before the prepared term
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK202')).id, termId: (await pastTerm(2026, 'genap')).id, score: 80, semester: 2 })
  const rows = () => db.select({ termId: enrollments.termId, leftReason: enrollments.leftReason }).from(enrollments)
    .where(and(eq(enrollments.studentProfileId, s.profileId), inArray(enrollments.termId, [now.id, next.id]))).orderBy(enrollments.termId)
  const byTerm = (r: { termId: string | null; leftReason: string | null }[]) => Object.fromEntries(r.map((x) => [x.termId === now.id ? 'now' : 'next', x.leftReason]))
  expect(byTerm(await rows())).toEqual({ now: null, next: null })
  await lulusNow(s.profileId)
  // This semester's row stays on its list, marked; the prepared semester's goes
  expect(byTerm(await rows())).toEqual({ now: 'status' })
  expect((await undoLulus(s.profileId)).status).toBe(200)
  expect(byTerm(await rows())).toEqual({ now: null, next: null })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// Pulihkan after Lulus: the graduate's row of the restored class stays cancelled, out of the count (fix round 1, finding 4)
test('Pulihkan keeps a Lulus student\'s row of the restored class cancelled', async () => {
  fakeKasir.configured = false
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const s = await ready('24FBS1001')
  const retake = await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: null, left: 'cancelled' })
  await db.update(enrollments).set({ source: 'manual' }).where(eq(enrollments.id, retake.enrollmentId))
  await db.execute(sql`update class_offerings set cancelled_at = now() where id = ${retake.offeringId}`)
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
  expect((await post(`/api/class-offerings/${retake.offeringId}/restore`, undefined)).status).toBe(200)
  expect(await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.id, retake.enrollmentId))).toEqual([{ leftReason: 'cancelled' }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// Belt and braces (fix round 2): a started semester ranking after the active one (data from before Mulai refused that, or the
// previous release) keeps its scored rows when the student leaves In house
test('Lulus keeps a scored row of a started semester that ranks after the active one', async () => {
  fakeKasir.configured = false
  const b = await makeTerm({ academicYear: 2027, kind: 'genap' })
  await ownerDb.execute(sql`update terms set started_at = now() where id = ${b.id}`)
  await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const s = await ready('24FBS1001')
  const row = await tookCourse(s.profileId, { courseId: (await makeCourse('MK201')).id, termId: b.id, score: 75 })
  expect((await skippedBy([s.profileId])).changedIds).toEqual([s.profileId])
  expect(await db.select({ ujian: enrollments.scoreUjian }).from(enrollments).where(eq(enrollments.id, row.enrollmentId))).toEqual([{ ujian: '75.00' }])
})

// A term the previous release started (rollback window) is active or closed with started_at null: it has started all the same
test('a closed or active semester with no started_at still counts as started', async () => {
  fakeKasir.configured = false
  const closed = await pastTerm(2026, 'ganjil')
  await ownerDb.execute(sql`update terms set started_at = null`)
  const s = await ready('24FBS1001')
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: closed.id, score: 0 })
  expect((await skippedBy([s.profileId])).skipped).toEqual([[s.profileId, 'NILAI_MATA_KULIAH', expect.stringContaining('MK101 Mata Kuliah MK101 (0).')]])
})

// Pulihkan keeps only a hand-added retake of a Lulus student out; a row from the kelas comes back moved, as before, so
// Urungkan lulus puts the student back in that class (fix round 2)
test('Pulihkan brings a Lulus student\'s kelas row back moved, and Urungkan lulus rejoins it', async () => {
  fakeKasir.configured = false
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, code: 'FBS-26A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await returned({ nim: '26FBS1001', cohortId: kelas.id })
  expect((await send(s.profileId)).status).toBe(200)
  expect((await post('/api/class-offerings/generate', { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] })).status).toBe(200)
  const row = firstRow(await db.select({ id: enrollments.id, offeringId: enrollments.offeringId }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId)))
  expect((await post(`/api/class-offerings/${row.offeringId}/cancel`, undefined)).status).toBe(200)
  await lulusNow(s.profileId)
  expect((await post(`/api/class-offerings/${row.offeringId}/restore`, undefined)).status).toBe(200)
  const reason = async () => defined((await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.id, row.id)))[0]).leftReason
  expect(await reason()).toBe('moved')
  expect((await undoLulus(s.profileId)).status).toBe(200)
  expect(await reason()).toBeNull()
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

// A D2 entry back from the tempat magang (Kembali on 20 Oct 2026), no laporan yet, then Lanjut program to D3: the D3 entry
// has no magang of its own and counts the D2 one (latest_magang)
async function returnedThenD3(nim: string) {
  const d2 = await makeStudent({ nim, name: 'Ayu', jurusan: 'FBS', level: 'd2', statusSince: '2026-08-01' })
  expect((await (await post('/api/magang/start', { target: { ids: [d2.profileId] }, ...(await placement()), since: '2026-09-01' })).json()).changed).toBe(1)
  await kembali(d2.profileId)
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  expect(res.status).toBe(201)
  return { d2: d2.profileId, d3: ((await res.json()) as { id: string }).id }
}

test('a D2 back from magang that went on to D3 hands its laporan in on the D3 entry, and the D3 graduates on it', async () => {
  const { d2, d3 } = await returnedThenD3('24FBS1001')
  expect(await (await preview(d3)).json()).toEqual({ outcome: 'diterima', needsReturnDate: false })
  expect(await (await send(d3)).json()).toEqual({ outcome: 'diterima' })
  // Onto the D2 magang the D3 entry counts, named by the program the student is in now
  expect(await magangOf(d2)).toMatchObject([{ laporanDriveId: 'drive-1', laporanReceivedOn: today(), endedAs: 'kembali' }])
  expect(fakeDrive.uploads.map((u) => u.name)).toEqual(['24FBS1001 - Ayu - D3 FBS - Laporan akhir.pdf'])
  // Urungkan unggah laporan through the D3 entry: the laporan goes, D3 stays In house
  expect((await undoUpload(d3)).status).toBe(204)
  expect(await magangOf(d2)).toMatchObject([{ laporanDriveId: null, endedAs: 'kembali' }])
  expect([defined(await profileOf(d3)).status, fakeDrive.trashed]).toEqual(['in_house', ['drive-1']])
  // Uploaded again, the ujian laporan magang failed: a revised laporan replaces it
  expect((await send(d3)).status).toBe(200)
  expect((await gradeExam(app, d3, 'ujian_laporan', 0)).status).toBe(200)
  expect(await (await send(d3)).json()).toEqual({ outcome: 'ganti_file' })
  await graduateWithNilai(app, d3)
  expect(defined(await profileOf(d3)).status).toBe('lulus')
  // A Lulus D3 on the carried magang replaces its file
  expect(await (await preview(d3)).json()).toEqual({ outcome: 'ganti_file', needsReturnDate: false })
  expect(await (await send(d3)).json()).toEqual({ outcome: 'ganti_file' })
  expect(await magangOf(d2)).toMatchObject([{ laporanDriveId: 'drive-5' }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('a laporan carried from a Lulus D2 entry is not changed through the D3 entry; D1 to D2 carries nothing', async () => {
  const d2 = await makeStudent({ nim: '24FBS1001', name: 'Ayu', jurusan: 'FBS', level: 'd2', statusSince: '2026-08-01' })
  expect((await (await post('/api/magang/start', { target: { ids: [d2.profileId] }, ...(await placement()), since: '2026-09-01' })).json()).changed).toBe(1)
  await kembali(d2.profileId)
  expect((await send(d2.profileId)).status).toBe(200)
  await graduateWithNilai(app, d2.profileId)
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  const d3 = ((await res.json()) as { id: string }).id
  const locked = { code: 'LAPORAN_TERKUNCI', message: 'Laporan akhir ini milik program D2 yang sudah Lulus, jadi tidak diubah lewat program ini. Bila filenya salah, ganti di data program D2.' }
  for (const r of [await preview(d3), await send(d3), await undoUpload(d3)]) expect([r.status, (await r.json()).error]).toEqual([409, locked])
  expect(fakeDrive.uploads).toHaveLength(1)
  // The Lulus D2 entry still replaces its own file
  expect(await (await send(d2.profileId)).json()).toEqual({ outcome: 'ganti_file' })

  // A D1 magang never counts for D2: the D2 entry has no magang to hand a laporan in for
  const d1 = await returned({ nim: '24FBS1002' })
  const next = await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))
  expect((await (await preview(((await next.json()) as { id: string }).id)).json()).error.code).toBe('MAGANG_REQUIRED')
})

// SAK-84: the D3 page reads why a carried laporan can't change through it, so it offers no action the API refuses
test('the student view says when a carried laporan is locked to the earlier entry', async () => {
  const lock = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()).magang.laporanLock
  // Handed in through the D3 entry: it is the D3's step, and Urungkan works there
  const through = await returnedThenD3('24FBS1001')
  expect((await send(through.d3)).status).toBe(200)
  expect(await lock(through.d3)).toBeNull()
  // In on the D2 before Lanjut program: Urungkan on the D3 is refused (the step before is Urungkan lanjut program)
  const before = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd2', statusSince: '2026-08-01' })
  expect((await (await post('/api/magang/start', { target: { ids: [before.profileId] }, ...(await placement()), since: '2026-09-01' })).json()).changed).toBe(1)
  await kembali(before.profileId)
  expect((await send(before.profileId)).status).toBe(200)
  const naik = ((await (await post(`/api/students/${before.profileId}/continue`, await lanjutBody({ level: 'd3' }))).json()) as { id: string }).id
  expect(await lock(before.profileId)).toBeNull()
  expect(await lock(naik)).toBe('lanjut')
  expect((await (await undoUpload(naik)).json()).error.code).toBe('LANGKAH_BERUBAH')
  // Ganti laporan stays offered there, and the API takes it
  expect(await (await send(naik)).json()).toEqual({ outcome: 'ganti_file' })
  // A Lulus D2's laporan: neither Ganti laporan nor Urungkan through the D3 (LAPORAN_TERKUNCI)
  const d2 = await makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd2', statusSince: '2026-08-01' })
  expect((await (await post('/api/magang/start', { target: { ids: [d2.profileId] }, ...(await placement()), since: '2026-09-01' })).json()).changed).toBe(1)
  await kembali(d2.profileId)
  expect((await send(d2.profileId)).status).toBe(200)
  await graduateWithNilai(app, d2.profileId)
  const d3 = ((await (await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))).json()) as { id: string }).id
  expect(await lock(d3)).toBe('lulus')
  // The Lulus D2 replaces its own file after the D3 exists: still locked for the D3
  expect(await (await send(d2.profileId)).json()).toEqual({ outcome: 'ganti_file' })
  expect(await lock(d3)).toBe('lulus')
})

test('Urungkan lulus while a semester runs audits the classes it brings back under who pressed it', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026 })
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', cohortId: kelas.id, ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'diterima' })
  expect((await post('/api/class-offerings/generate', { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] })).status).toBe(200)
  await lulusNow(s.profileId)
  expect((await (await undoLulus(s.profileId)).json()).changed).toBe(1)
  const last = firstRow(await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.classes_followed'), eq(auditLogs.entityId, s.profileId))).orderBy(desc(auditLogs.id)).limit(1))
  expect([last.after, last.actorId === null]).toEqual([expect.objectContaining({ from: 'lulus', to: 'in_house' }), false])
})

// Urungkan lulus deletes the wisuda record, and every wisuda step is an audit row about that record: the steps must still
// say whose they are in Log Audit, and stay in the student's Riwayat perubahan
test('the wisuda steps of a Lulus that was undone keep their student in Log Audit and in Riwayat perubahan', async () => {
  await makeRound(OPEN)
  const s = await returned({ nim: '24FBS1001', name: 'Ayu' })
  expect((await send(s.profileId)).status).toBe(200)
  await lulusNow(s.profileId)
  const { id: recordId } = firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords))
  for (const action of ['tandai_bayar', 'hapus_tanda_bayar']) expect(await (await post('/api/graduation-candidates/actions', { action, ids: [recordId] })).json()).toMatchObject({ changed: 1 })
  const adminCookie = await cookieFor(app, 'admin_sistem')
  const log = async () => (await (await call(app, 'GET', `/api/audit-logs?entityId=${recordId}`, { cookie: adminCookie })).json())
  const history = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}/changes`, { cookie: await cookieFor(app) })).json()).items.map((i: { action: string }) => i.action)
  const steps = ['graduation.hapus_tanda_bayar', 'graduation.tandai_bayar']
  expect((await log()).names[recordId]).toBe('Ayu (24FBS1001)')
  expect((await history()).filter((a: string) => a.startsWith('graduation.'))).toEqual(steps)

  expect(await (await undoLulus(s.profileId)).json()).toMatchObject({ changed: 1 })
  expect((await log()).names[recordId]).toBe('Ayu (24FBS1001)')
  const after = await history()
  expect(after[0]).toBe('student.lulus_undone')
  expect(after.filter((a: string) => a.startsWith('graduation.'))).toEqual(steps)
})

test('Urungkan unggah laporan of a Lulus the upload made names the wisuda record it removed too', async () => {
  const s = await returned({ nim: '24FBS1002' })
  expect((await send(s.profileId)).status).toBe(200)
  await asOldUploadLulus(s.profileId)
  const { id: recordId } = firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords))
  expect((await undoUpload(s.profileId)).status).toBe(204)
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.laporan_undone')))
  expect(log.before).toMatchObject({ wisudaRecordId: recordId })
})
