// D3's tugas akhir (SPI 2026-12-01): Unggah tugas akhir once the magang passed, the dosen penguji tugas akhir and its
// nilai, Urungkan unggah tugas akhir, and the steps it blocks (Mulai magang, Urungkan unggah laporan, Urungkan lanjut program)
import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { studentNilaiOf } from '../src/modules/magang/grades.ts'
import { examGrades, tugasAkhir } from '../src/modules/magang/schema.ts'
import type { GraderRole } from '../src/modules/magang/exam-sql.ts'
import type { Level } from '../src/types.ts'
import { aspects, call, cookieFor, gradeExam, graduateWithNilai, lanjutBody, loginAs, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, setStatus, sheetFile, tookCourse, upload, readXlsx } from './helpers.ts'
import { fakeDrive } from './fake-drive.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
// Read at each use, not when the file loads, so a run crossing midnight WITA still matches what the API wrote
const today = () => witaDate(new Date())

const form = async (path: string, studentProfileId: string, file = new File([PDF], 'tugas-akhir.pdf')) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', file)
  return app.request(path, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })
}
const send = (id: string, file?: File) => form('/api/magang/tugas-akhir', id, file)
const post = async (path: string, json: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
// Simpan nilai of one tugas akhir grader (PATCH /api/magang/nilai)
const nilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, exam: 'tugas_akhir', ...json } })
const magangNilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, exam: 'ujian_laporan', ...json } })
// Every aspect of the pembimbing (three) or of a penguji (five) at v
const pbs = (v: number | null) => aspects('pembimbing', v)
const pgs = (v: number | null) => aspects('penguji_1', v)
const W = { pembimbing: { format: 40, bimbingan: 30, ketepatan: 30 }, penguji: { pendahuluan: 20, teori: 20, pembahasan: 20, presentasi: 20, materi: 20 } }
const gradesOf = async (taId: string) => db.select().from(examGrades).where(eq(examGrades.tugasAkhirId, taId)).orderBy(examGrades.role)
// Optional: some tests check the row is gone
const taOf = async (id: string) => (await db.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, id)))[0]
const error = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]

// Back from the tempat magang with the laporan in (the upload records Kembali), then the nilai ujian laporan magang by its
// three dosen, each part `ujianLaporan` (75 by default; null: not graded)
async function backWithLaporan(o: { nim?: string; level?: Level; ujianLaporan?: number | null } = {}) {
  const pembimbing = await makeDosen()
  const s = await makeStudent({ nim: o.nim ?? '24FBS1001', name: 'Ayu', jurusan: 'FBS', level: o.level ?? 'd3', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: pembimbing.id })
  expect((await form('/api/magang/laporan', s.profileId, new File([PDF], 'laporan.pdf'))).status).toBe(200)
  if (o.ujianLaporan !== null) expect((await gradeExam(app, s.profileId, 'ujian_laporan', o.ujianLaporan ?? 75)).status).toBe(200)
  return { ...s, pembimbing }
}

test('D3 uploads a tugas akhir once the magang passed, and uploading again replaces the file', async () => {
  const s = await backWithLaporan()
  const res = await send(s.profileId)
  expect([res.status, await res.json()]).toEqual([200, { outcome: 'diterima' }])
  const first = defined(await taOf(s.profileId))
  expect(first).toMatchObject({ name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', receivedOn: today(), driveId: 'drive-2' })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.uploaded')))
  expect([log.entityType, log.entityId]).toEqual(['student', s.profileId])

  const again = await send(s.profileId)
  expect([again.status, await again.json()]).toEqual([200, { outcome: 'ganti_file' }])
  const second = defined(await taOf(s.profileId))
  expect(second).toMatchObject({ driveId: 'drive-3', receivedOn: first.receivedOn, receivedAt: first.receivedAt })
  // The replaced file goes to the Drive trash once the new one is saved
  expect(fakeDrive.trashed).toEqual(['drive-2'])
  // The student page shows it
  const student = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(student.tugasAkhir).toEqual({ document: { name: second.name, url: `/api/students/${s.profileId}/tugas-akhir`, receivedOn: today() }, nilai: expect.objectContaining({ average: null, done: 0 }) })
  expect(student.tugasAkhir.nilai.graders.map((g: { role: string; dosen: unknown }) => [g.role, g.dosen])).toEqual([['pembimbing', null], ['penguji_1', null], ['penguji_2', null]])
  // ...as a download through the app, never a Drive link (owner, 2026-12-04), for whoever reads the student page
  for (const role of ['staf_akademik', 'pimpinan'] as const) {
    const res = await call(app, 'GET', student.tugasAkhir.document.url, { cookie: await cookieFor(app, role) })
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringContaining('Tugas%20akhir.pdf')])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fakeDrive.uploads.at(-1)!.bytes)
  }
  expect((await call(app, 'GET', student.tugasAkhir.document.url, { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
})

test('refused before the magang passed, and for D1 and D2', async () => {
  const s = await backWithLaporan({ ujianLaporan: null })
  const none = await send(s.profileId)
  expect([none.status, (await none.json()).error]).toEqual([409, { code: 'MAGANG_BELUM_LULUS', message: 'Magangnya belum lulus. Tugas akhir diunggah setelah laporan akhir diterima dan nilai ujian laporan magang dari ketiga dosen lulus (lebih dari 0).' }])
  // Two of its three dosen passed it: the average waits for the third
  expect((await magangNilai(s.profileId, { role: 'pembimbing', scores: pbs(80) })).status).toBe(200)
  expect((await magangNilai(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id, scores: pgs(80) })).status).toBe(200)
  expect(await error(await send(s.profileId))).toEqual([409, 'MAGANG_BELUM_LULUS'])
  expect((await gradeExam(app, s.profileId, 'ujian_laporan', 0)).status).toBe(200)
  expect(await error(await send(s.profileId))).toEqual([409, 'MAGANG_BELUM_LULUS'])
  // Every refusal comes before the file goes to Drive
  expect(fakeDrive.uploads.map((u) => u.name)).toEqual(['24FBS1001 - Ayu - D3 FBS - Laporan akhir.pdf'])

  for (const [nim, level] of [['24FBS1002', 'd1'], ['24FBS1003', 'd2']] as const) {
    const other = await backWithLaporan({ nim, level })
    expect(await error(await send(other.profileId))).toEqual([409, 'TUGAS_AKHIR_TIDAK_ADA'])
    expect(await error(await nilai(other.profileId, { role: 'pembimbing', dosenId: (await makeDosen()).id }))).toEqual([409, 'TUGAS_AKHIR_TIDAK_ADA'])
    const student = await (await call(app, 'GET', `/api/students/${other.profileId}`, { cookie: await cookieFor(app) })).json()
    expect(student.tugasAkhir).toBeNull()
  }
  // Not a PDF
  const s2 = await backWithLaporan({ nim: '24FBS1004' })
  expect(await error(await send(s2.profileId, new File([PDF], 'ta.docx')))).toEqual([415, 'FILE_TYPE_NOT_ALLOWED'])
})

test('tugas akhir graders: staff pick the pembimbing and the penguji on a D3, even before the document; parts wait for it', async () => {
  const s = await backWithLaporan()
  const [pb, p1, p2] = [await makeDosen({ name: 'Bu Pembimbing TA' }), await makeDosen({ name: 'Pak Penguji Satu' }), await makeDosen({ name: 'Bu Penguji Dua' })]
  // Picked ahead: a tugas akhir row with no document holds the grader; removed again, nothing is left of it
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: pb.id })).status).toBe(200)
  expect(await taOf(s.profileId)).toMatchObject({ driveId: null })
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: null })).status).toBe(200)
  expect(await taOf(s.profileId)).toBeUndefined()
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: pb.id })).status).toBe(200)
  const early = await nilai(s.profileId, { role: 'pembimbing', scores: pbs(80) })
  expect([early.status, (await early.json()).error]).toEqual([409, { code: 'TUGAS_AKHIR_BELUM_ADA', message: 'Tugas akhirnya belum diunggah. Unggah tugas akhir dulu, lalu isi nilainya.' }])
  expect((await send(s.profileId)).status).toBe(200)
  expect(await error(await nilai(s.profileId, { role: 'penguji_1', scores: pgs(80) }))).toEqual([409, 'PENGUJI_BELUM_ADA'])
  const staff = (await makeStudent({ nim: '24FBS1009', jurusan: 'FBS', level: 'd1' })).userId
  expect(await error(await nilai(s.profileId, { role: 'penguji_1', dosenId: staff }))).toEqual([400, 'NOT_A_LECTURER'])
  // Three different people (Review Focus 2); the magang's dosen pembimbing may grade the tugas akhir
  expect(await error(await nilai(s.profileId, { role: 'penguji_1', dosenId: pb.id }))).toEqual([409, 'DOSEN_SAMA'])
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: s.pembimbing.id })).status).toBe(200)
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: p1.id, scores: pgs(80) })).status).toBe(200)
  expect((await nilai(s.profileId, { role: 'penguji_2', dosenId: p2.id, scores: { ...pgs(90), materi: 60 } })).status).toBe(200)
  const sama = await nilai(s.profileId, { role: 'pembimbing', dosenId: p2.id })
  expect([sama.status, (await sama.json()).error]).toEqual([409, { code: 'DOSEN_SAMA', message: 'Dosen ini sudah menjadi Penguji 2 tugas akhir. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.' }])

  // The answer is the student's whole nilai, as studentNilaiOf reads it for the tugas akhir too
  const res = await nilai(s.profileId, { role: 'pembimbing', scores: pbs(70) })
  const expected = {
    ujianLaporan: expect.objectContaining({ done: 3, average: 75 }),
    ujianLaporanLocked: null,
    tugasAkhir: {
      weights: W, average: 78, done: 3,
      graders: [
        { role: 'pembimbing', dosen: { id: pb.id, name: 'Bu Pembimbing TA' }, scores: pbs(70), result: 70 },
        { role: 'penguji_1', dosen: { id: p1.id, name: 'Pak Penguji Satu' }, scores: pgs(80), result: 80 },
        { role: 'penguji_2', dosen: { id: p2.id, name: 'Bu Penguji Dua' }, scores: { ...pgs(90), materi: 60 }, result: 84 },
      ],
    },
  }
  expect([res.status, await res.json()]).toEqual([200, expected])
  expect(await studentNilaiOf(db, s.profileId)).toEqual(expected)
  // The weights are frozen on the tugas akhir at its first aspect
  const ta = defined(await taOf(s.profileId))
  expect([ta.weightFormat, ta.weightBimbingan, ta.weightKetepatan, ta.weightPendahuluan, ta.weightTeori, ta.weightPembahasan, ta.weightPresentasi, ta.weightMateri]).toEqual([40, 30, 30, 20, 20, 20, 20, 20])
  expect((await gradesOf(ta.id)).map((g) => [g.role, g.dosenId])).toEqual([['pembimbing', pb.id], ['penguji_1', p1.id], ['penguji_2', p2.id]])
  // One audit row per save that changed something, as tugas_akhir.nilai_saved on the student
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.nilai_saved')).orderBy(auditLogs.id)
  expect(logs).toHaveLength(7)
  expect([logs.at(-1)!.entityType, logs.at(-1)!.entityId, logs.at(-1)!.before, logs.at(-1)!.after]).toEqual(['student', s.profileId,
    { exam: 'tugas_akhir', role: 'pembimbing', ...pbs(null) }, { exam: 'tugas_akhir', role: 'pembimbing', tugasAkhirId: ta.id, ...pbs(70) }])
})

test('taking out the last grader keeps an uploaded tugas akhir', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const uploaded = defined(await taOf(s.profileId))
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: (await makeDosen()).id })).status).toBe(200)
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: null })).status).toBe(200)
  expect(await gradesOf(uploaded.id)).toEqual([])
  expect(await taOf(s.profileId)).toMatchObject({ id: uploaded.id, driveId: uploaded.driveId })
})

test('a tugas akhir grader saves their own parts on the dosen page; the magang\'s pembimbing and other dosen are not found', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const p1 = await makeDosen()
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: p1.id })).status).toBe(200)
  const give = (cookie: string, json: object) => call(app, 'PATCH', '/api/me/nilai', { cookie, json: { studentProfileId: s.profileId, exam: 'tugas_akhir', ...json } })
  const own = await give(await loginAs(app, p1), { scores: { ...pgs(80), materi: 82.5 } })
  expect([own.status, await own.json()]).toEqual([200, { role: 'penguji_1', weights: W.penguji, scores: { ...pgs(80), materi: 82.5 }, result: 80.5, average: null, done: 1 }])
  const row = firstRow(await gradesOf(defined(await taOf(s.profileId)).id))
  expect([row.scoreMateri, row.scoredById]).toEqual(['82.50', p1.id])
  for (const cookie of [await loginAs(app, s.pembimbing), await loginAs(app, await makeDosen())]) {
    expect(await error(await give(cookie, { scores: pgs(10) }))).toEqual([404, 'STUDENT_NOT_FOUND'])
  }
  // A D1 has no tugas akhir to grade
  const d1 = await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  expect(await error(await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, d1.pembimbing), json: { studentProfileId: d1.profileId, exam: 'tugas_akhir', scores: pbs(10) } }))).toEqual([404, 'STUDENT_NOT_FOUND'])
})

test('locked once Lulus: only the file is replaced', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const penguji = await makeDosen()
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: penguji.id, scores: pgs(80) })).status).toBe(200)
  await setStatus(s.profileId, 'lulus')
  const locked = await nilai(s.profileId, { role: 'penguji_1', scores: pgs(70) })
  expect([locked.status, (await locked.json()).error]).toEqual([409, { code: 'NILAI_TERKUNCI', message: 'Sudah Lulus, jadi nilai tugas akhir dan dosen penilainya tidak diubah lagi. Urungkan lulus dulu bila salah.' }])
  expect(await error(await nilai(s.profileId, { role: 'penguji_2', dosenId: (await makeDosen()).id }))).toEqual([409, 'NILAI_TERKUNCI'])
  // Lulus is said before someone who is no dosen
  expect(await error(await nilai(s.profileId, { role: 'penguji_2', dosenId: s.userId }))).toEqual([409, 'NILAI_TERKUNCI'])
  expect(await error(await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, penguji), json: { studentProfileId: s.profileId, exam: 'tugas_akhir', scores: pgs(70) } }))).toEqual([409, 'NILAI_TERKUNCI'])
  expect(await error(await post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId }))).toEqual([409, 'NOT_STUDYING'])
  expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'ganti_file' })
})

test('undo: refused while a nilai is given; without one the document goes to the trash', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const penguji = (await makeDosen()).id
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: penguji, scores: pgs(70) })).status).toBe(200)
  const undo = () => post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId })
  expect(await error(await undo())).toEqual([409, 'NILAI_ADA'])
  // The penguji stays with the entry, ready for the right document
  expect((await nilai(s.profileId, { role: 'penguji_1', scores: pgs(null) })).status).toBe(200)
  expect((await undo()).status).toBe(204)
  expect(await taOf(s.profileId)).toMatchObject({ driveId: null, name: null, receivedOn: null, receivedAt: null })
  expect(fakeDrive.trashed).toEqual(['drive-2'])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.undone'))).toHaveLength(1)
  // Without a penguji either, nothing is left of it
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: null })).status).toBe(200)
  expect(await taOf(s.profileId)).toBeUndefined()
  // Nothing to undo
  expect(await error(await undo())).toEqual([409, 'TUGAS_AKHIR_BELUM_ADA'])

  const t = await backWithLaporan({ nim: '24FBS1002' })
  expect((await send(t.profileId)).status).toBe(200)
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: t.profileId })).status).toBe(204)
  expect(await taOf(t.profileId)).toBeUndefined()
})

test('guards: Urungkan unggah laporan waits for Urungkan unggah tugas akhir; Mulai magang stays shut after a Kembali, a failing nilai included', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  // The nilai emptied, so the tugas akhir is what holds the laporan
  for (const role of ['pembimbing', 'penguji_1', 'penguji_2'] as GraderRole[]) expect((await magangNilai(s.profileId, { role, scores: aspects(role, null) })).status).toBe(200)
  expect(await error(await post('/api/magang/laporan/undo', { studentProfileId: s.profileId }))).toEqual([409, 'TUGAS_AKHIR_ADA'])
  // A failing nilai ujian laporan magang doesn't open Mulai magang again: staff change the nilai instead
  const t = await backWithLaporan({ nim: '24FBS1002', ujianLaporan: 0 })
  expect((await studentNilaiOf(db, t.profileId)).ujianLaporan).toMatchObject({ average: 0, done: 3 })
  const start = await post('/api/magang/start', { target: { ids: [s.profileId, t.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, supervisorId: (await makeDosen()).id })
  expect((await start.json()).skipped.map((k: { id: string; reason: string }) => [k.id, k.reason]).sort()).toEqual([[s.profileId, 'SUDAH_KEMBALI'], [t.profileId, 'SUDAH_KEMBALI']].sort())
})

// A D3 entry with no magang of its own counts the one of its D2 entry (latest_magang)
async function d2ToD3() {
  const d2 = await backWithLaporan({ level: 'd2' })
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  expect(res.status).toBe(201)
  return { d2: d2.profileId, d3: ((await res.json()) as { id: string }).id }
}

test('a D3 whose magang came from D2 uploads its tugas akhir, and blocks the undo of that laporan and of Lanjut program', async () => {
  const { d2, d3 } = await d2ToD3()
  expect(await (await send(d3)).json()).toEqual({ outcome: 'diterima' })
  expect(await taOf(d3)).toMatchObject({ name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf' })
  // The D2 laporan holds the D3 tugas akhir up, its nilai emptied or not
  for (const role of ['pembimbing', 'penguji_1', 'penguji_2'] as GraderRole[]) expect((await magangNilai(d3, { role, scores: aspects(role, null) })).status).toBe(200)
  expect(await error(await post('/api/magang/laporan/undo', { studentProfileId: d2 }))).toEqual([409, 'LANGKAH_BERUBAH'])
  // Through the D3 entry too: the laporan came in before the D3 entry began, so a new file replaces it instead
  const undoD3 = await post('/api/magang/laporan/undo', { studentProfileId: d3 })
  expect([undoD3.status, (await undoD3.json()).error.message]).toEqual([409, expect.stringContaining('setelah laporan ini diterima, jadi unggahannya tidak bisa diurungkan. Bila filenya salah, unggah yang benar untuk menggantinya.')])
  // Urungkan lanjut program would lose the tugas akhir
  const cancel = await call(app, 'POST', `/api/students/${d3}/cancel-continue`, { cookie: await cookieFor(app) })
  expect(await error(cancel)).toEqual([409, 'TUGAS_AKHIR_ADA'])
  // A penguji alone goes with the entry
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: d3 })).status).toBe(204)
  expect((await nilai(d3, { role: 'penguji_1', dosenId: (await makeDosen()).id })).status).toBe(200)
  // A part with no document, which the app never leaves (written straight here), is emptied first
  await db.update(examGrades).set({ scoreMateri: '70' }).where(eq(examGrades.exam, 'tugas_akhir'))
  expect(await error(await call(app, 'POST', `/api/students/${d3}/cancel-continue`, { cookie: await cookieFor(app) }))).toEqual([409, 'NILAI_ADA'])
  await db.update(examGrades).set({ scoreMateri: null }).where(eq(examGrades.exam, 'tugas_akhir'))
  expect((await call(app, 'POST', `/api/students/${d3}/cancel-continue`, { cookie: await cookieFor(app) })).status).toBe(200)
  expect(await db.select().from(tugasAkhir)).toEqual([])
  expect(await db.select().from(examGrades).where(eq(examGrades.exam, 'tugas_akhir'))).toEqual([])
})

test('graduateWithNilai gives a D3 its tugas akhir through the API before Luluskan', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await form('/api/magang/laporan', s.profileId, new File([PDF], 'laporan.pdf'))).status).toBe(200)
  await graduateWithNilai(app, s.profileId)
  const ta = defined(await taOf(s.profileId))
  expect(ta).toMatchObject({ name: '24FBS1001 - Test User - D3 FBS - Tugas akhir.pdf' })
  expect((await studentNilaiOf(db, s.profileId)).tugasAkhir).toMatchObject({ average: 80, done: 3 })
})

// The Magang page's Tugas akhir list, the Nilai filter and the siap diluluskan count (the list's Laporan diterima + Nilai lulus)
const idsOf = async (query: string) => ((await (await call(app, 'GET', `/api/students?${query}`, { cookie: await cookieFor(app) })).json()) as { items: { id: string }[] }).items.map((i) => i.id)

test('Tugas akhir list: a D3 with the laporan in and no tugas akhir document, until the document comes in', async () => {
  const d3 = await backWithLaporan({ nim: '24FBS1001' })
  const d1 = await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  expect(await idsOf('magang=tugas_akhir')).toEqual([d3.profileId])
  expect(await idsOf('magang=menunggu_lunas')).toEqual([d1.profileId])
  // A grader alone is no document
  expect((await nilai(d3.profileId, { role: 'pembimbing', dosenId: (await makeDosen()).id })).status).toBe(200)
  expect(await idsOf('magang=tugas_akhir')).toEqual([d3.profileId])
  expect((await send(d3.profileId)).status).toBe(200)
  expect(await idsOf('magang=tugas_akhir')).toEqual([])
  expect((await idsOf('magang=menunggu_lunas')).sort()).toEqual([d1.profileId, d3.profileId].sort())
  // The list's own Excel file is known
  expect((await call(app, 'GET', '/api/students/export?magang=tugas_akhir', { cookie: await cookieFor(app) })).status).toBe(200)
})

// The list follows the upload's gate: only a D3 whose nilai ujian laporan magang passed
test('Tugas akhir list: a D3 waits in Laporan diterima until its nilai ujian laporan magang passed, and leaves the list with the document', async () => {
  const s = await backWithLaporan({ ujianLaporan: null })
  const lists = async () => [await idsOf('magang=tugas_akhir'), await idsOf('magang=menunggu_lunas')]
  // No average yet: two of the three dosen
  expect((await magangNilai(s.profileId, { role: 'pembimbing', scores: pbs(80) })).status).toBe(200)
  expect((await magangNilai(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id, scores: pgs(80) })).status).toBe(200)
  expect(await lists()).toEqual([[], [s.profileId]])
  expect((await gradeExam(app, s.profileId, 'ujian_laporan', 0)).status).toBe(200)
  expect(await lists()).toEqual([[], [s.profileId]])
  expect((await gradeExam(app, s.profileId, 'ujian_laporan', 70)).status).toBe(200)
  expect(await lists()).toEqual([[s.profileId], []])
  expect((await send(s.profileId)).status).toBe(200)
  expect(await lists()).toEqual([[], [s.profileId]])
})

test('list rows carry the tugas akhir once its document is in, with its nilai, whatever the ujian laporan (SAK-37)', async () => {
  const d3 = await backWithLaporan({ nim: '24FBS1001' })
  const d1 = await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  const rows = async () => Object.fromEntries(((await (await call(app, 'GET', '/api/students?magang=tugas_akhir&magang=menunggu_lunas', { cookie: await cookieFor(app) })).json()) as { items: { id: string; magang: { tugasAkhir: unknown } }[] }).items.map((i) => [i.id, i.magang.tugasAkhir]))
  expect(await rows()).toEqual({ [d3.profileId]: null, [d1.profileId]: null })
  expect((await send(d3.profileId)).status).toBe(200)
  expect((await rows())[d3.profileId]).toEqual({ average: null, done: 0 })
  expect((await gradeExam(app, d3.profileId, 'tugas_akhir', 0)).status).toBe(200)
  expect((await rows())[d3.profileId]).toEqual({ average: 0, done: 3 })
  // Re-grading the ujian laporan magang (one aspect emptied) doesn't hide the tugas akhir
  expect((await magangNilai(d3.profileId, { role: 'pembimbing', scores: pbs(null) })).status).toBe(200)
  expect((await rows())[d3.profileId]).toEqual({ average: 0, done: 3 })
})

test('Tugas akhir list: a D3 entry on the magang carried from its D2 entry is in it, not in Belum magang', async () => {
  const d2 = await backWithLaporan({ nim: '24FBS1001', level: 'd2' })
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  expect(res.status).toBe(201)
  const d3 = ((await res.json()) as { id: string }).id
  expect(await idsOf('magang=tugas_akhir')).toEqual([d3])
  expect(await idsOf('magang=belum')).toEqual([])
})

test('Nilai filter: a D3 reads its nilai tugas akhir and every kurikulum semester like Luluskan', async () => {
  const s = await backWithLaporan()
  // Laporan in, no tugas akhir yet: belum
  expect(await idsOf('nilai=belum')).toEqual([s.profileId])
  expect((await send(s.profileId)).status).toBe(200)
  expect(await idsOf('nilai=belum')).toEqual([s.profileId])
  // One of its three dosen: still belum
  expect((await nilai(s.profileId, { role: 'pembimbing', dosenId: (await makeDosen()).id, scores: pbs(80) })).status).toBe(200)
  expect(await idsOf('nilai=belum')).toEqual([s.profileId])
  expect((await gradeExam(app, s.profileId, 'tugas_akhir', 0)).status).toBe(200)
  expect(await idsOf('nilai=gagal')).toEqual([s.profileId])
  expect((await gradeExam(app, s.profileId, 'tugas_akhir', 80)).status).toBe(200)
  expect(await idsOf('nilai=lulus')).toEqual([s.profileId])
  expect(await idsOf('magang=menunggu_lunas&nilai=lulus')).toEqual([s.profileId])
  // A kurikulum semester with no kelas kuliah between two taken ones: Luluskan would skip, so the filter says belum
  const [a, b, c] = await Promise.all([makeCourse('MK101'), makeCourse('MK102'), makeCourse('MK103')])
  for (const [i, course] of [a, b, c].entries()) await makePackage({ jurusan: 'FBS', level: 'd3', semester: i + 1, courseIds: [course.id] })
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: a.id, termId: term.id, score: 80, semester: 1 })
  await tookCourse(s.profileId, { courseId: c.id, termId: term.id, score: 80, semester: 3 })
  expect(await idsOf('nilai=belum')).toEqual([s.profileId])
  expect(await idsOf('nilai=lulus&magang=menunggu_lunas')).toEqual([])
})

test('the nilai import grades a D3 tugas akhir per grader: the Dosen picks the grader, parts need the document; the export shows its average', async () => {
  const HEAD = ['NIM', 'Program', 'Ujian', 'Peran', 'Dosen', 'Kesesuaian format', 'Keaktifan bimbingan', 'Ketepatan waktu', 'Pendahuluan', 'Konsep dan landasan teori',
    'Pembahasan, kesimpulan & saran', 'Cara presentasi', 'Penguasaan materi']
  const imp = async (rows: (string | null)[][], dryRun = false) => upload(app, `/api/magang/nilai/import${dryRun ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file: await sheetFile([HEAD, ...rows]) })
  // The eight aspect cells of a pembimbing row (its three filled) and of a penguji row (its five)
  const PB = (v: string | null) => [v, v, v, null, null, null, null, null]
  const PG = (v: string | null) => [null, null, null, v, v, v, v, v]
  const TA = 'Tugas akhir'
  await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  const noDocument = await backWithLaporan({ nim: '24FBS1003' })
  const ok = await backWithLaporan({ nim: '24FBS1001' })
  expect((await send(ok.profileId)).status).toBe(200)
  for (const name of ['Bu Pembimbing TA', 'Pak Penguji Satu', 'Bu Penguji Dua']) await makeDosen({ name })
  const bad = await imp([
    ['24FBS1002', 'D1', TA, 'Pembimbing', 'Bu Pembimbing TA', ...PB('80')],
    ['24FBS1003', 'D3', TA, 'Pembimbing', 'Bu Pembimbing TA', ...PB('80')],
    ['24FBS1001', 'D3', TA, 'Penguji 1', null, ...PG('80')],
    ['24FBS1001', 'D3', TA, 'Pembimbing', 'Pak Penguji Satu', ...PB(null)],
    ['24FBS1001', 'D3', TA, 'Penguji 2', 'Pak Penguji Satu', ...PG('80')],
  ])
  expect(bad.status).toBe(422)
  expect(((await bad.json()) as { error: { details: { errors: { row: number; column?: string; message: string }[] } } }).error.details.errors).toEqual([
    { row: 2, message: 'Program D1 tidak punya tugas akhir.' },
    { row: 3, message: 'Tugas akhirnya belum diunggah. Unggah tugas akhir dulu, lalu isi nilainya.' },
    { row: 4, column: 'Dosen', message: 'Pilih dosen Penguji 1 dulu, lalu isi nilainya.' },
    { row: 6, column: 'Dosen', message: 'Dosen ini sudah menjadi Pembimbing tugas akhir. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.' },
  ])
  expect(await gradesOf(defined(await taOf(ok.profileId)).id)).toEqual([])
  // A grader can be picked before the document is in
  const good = await imp([
    ['24FBS1001', 'D3', TA, 'Pembimbing', 'Bu Pembimbing TA', ...PB('70')],
    ['24FBS1001', 'D3', TA, 'Penguji 1', 'Pak Penguji Satu', ...PG('80')],
    ['24FBS1001', 'D3', TA, 'Penguji 2', 'Bu Penguji Dua', ...PG('85,5')],
    ['24FBS1003', 'D3', TA, 'Penguji 1', 'Pak Penguji Satu', ...PG(null)],
  ])
  expect([good.status, await good.json()]).toEqual([200, { imported: 4 }])
  expect((await studentNilaiOf(db, ok.profileId)).tugasAkhir).toMatchObject({ average: 78.5, done: 3 })
  expect((await gradesOf(defined(await taOf(noDocument.profileId)).id)).map((g) => g.role)).toEqual(['penguji_1'])
  expect((await imp([['24FBS1001', 'D3', TA, 'Penguji 1', null, ...PG(null)]])).status).toBe(422)

  // The Magang list exports: the nilai of each exam, its average or how many of the three dosen are done
  const exported = async (list: string) => {
    const rows = await readXlsx(await call(app, 'GET', `/api/students/export?magang=${list}`, { cookie: await cookieFor(app) }))
    const head = defined(rows[0])
    return rows.slice(1).map((r) => [r[0], r[head.indexOf('Nilai ujian laporan magang')], r[head.indexOf('Nilai tugas akhir')]])
  }
  expect(await exported('menunggu_lunas')).toEqual([['24FBS1001', '75', '78.5'], ['24FBS1002', '75', '']])
  expect(await exported('tugas_akhir')).toEqual([['24FBS1003', '75', '0 dari 3 dosen']])
})

test('Program edit to a level with no tugas akhir: refused while the document is in; a penguji alone goes with it', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const toD2 = async () => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { level: 'd2' } })
  expect(await error(await toD2())).toEqual([409, 'TUGAS_AKHIR_ADA'])
  // Urungkan unggah tugas akhir leaves the penguji, which the change then removes
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id })).status).toBe(200)
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId })).status).toBe(204)
  // A part with no document, which the app never leaves (written straight here), is emptied first
  const ta = defined(await taOf(s.profileId))
  await db.update(examGrades).set({ scoreMateri: '70' }).where(eq(examGrades.tugasAkhirId, ta.id))
  expect(await error(await toD2())).toEqual([409, 'NILAI_ADA'])
  await db.update(examGrades).set({ scoreMateri: null }).where(eq(examGrades.tugasAkhirId, ta.id))
  expect((await toD2()).status).toBe(200)
  expect(await taOf(s.profileId)).toBeUndefined()
  expect(await gradesOf(ta.id)).toEqual([])
})
