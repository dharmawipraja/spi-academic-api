// D3's tugas akhir (SPI 2026-12-01): Unggah tugas akhir once the magang passed, the dosen penguji tugas akhir and its
// nilai, Urungkan unggah tugas akhir, and the steps it blocks (Mulai magang, Urungkan unggah laporan, Urungkan lanjut program)
import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { tugasAkhir } from '../src/modules/magang/schema.ts'
import type { Level } from '../src/types.ts'
import { call, cookieFor, graduateWithNilai, lanjutBody, loginAs, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, setStatus, sheetFile, tookCourse, upload } from './helpers.ts'
import { fakeDrive } from './fake-drive.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const TODAY = witaDate(new Date())

const form = async (path: string, studentProfileId: string, file = new File([PDF], 'tugas-akhir.pdf')) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', file)
  return app.request(path, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })
}
const send = (id: string, file?: File) => form('/api/magang/tugas-akhir', id, file)
const post = async (path: string, json: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const nilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/tugas-akhir/nilai', { cookie: await cookieFor(app), json: { studentProfileId, ...json } })
const magangNilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, ...json } })
const taOf = async (id: string) => (await db.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, id)))[0]
const error = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]

// Back from the tempat magang with the laporan in (the upload records Kembali), then nilai magang and ujian laporan magang
async function backWithLaporan(o: { nim?: string; level?: Level; scores?: { magangScore?: number | null; ujianLaporanScore?: number | null } } = {}) {
  const pembimbing = await makeDosen()
  const s = await makeStudent({ nim: o.nim ?? '24FBS1001', name: 'Ayu', jurusan: 'FBS', level: o.level ?? 'd3', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: pembimbing.id })
  expect((await form('/api/magang/laporan', s.profileId, new File([PDF], 'laporan.pdf'))).status).toBe(200)
  const examinerId = (await makeDosen({ name: 'Penguji Laporan' })).id
  const res = await magangNilai(s.profileId, { magangScore: 80, examinerId, ujianLaporanScore: 75, ...o.scores })
  expect(res.status).toBe(200)
  return { ...s, pembimbing }
}

test('D3 uploads a tugas akhir once the magang passed, and uploading again replaces the file', async () => {
  const s = await backWithLaporan()
  const res = await send(s.profileId)
  expect([res.status, await res.json()]).toEqual([200, { outcome: 'diterima' }])
  const first = await taOf(s.profileId)
  expect(first).toMatchObject({ name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', receivedOn: TODAY, driveId: 'drive-2' })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.uploaded'))
  expect([log.entityType, log.entityId]).toEqual(['student', s.profileId])

  const again = await send(s.profileId)
  expect([again.status, await again.json()]).toEqual([200, { outcome: 'ganti_file' }])
  const second = await taOf(s.profileId)
  expect(second).toMatchObject({ driveId: 'drive-3', receivedOn: first.receivedOn, receivedAt: first.receivedAt })
  // The replaced file goes to the Drive trash once the new one is saved
  expect(fakeDrive.trashed).toEqual(['drive-2'])
  // The student page shows it
  const student = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(student.tugasAkhir).toEqual({ document: { name: second.name, url: `/api/students/${s.profileId}/tugas-akhir`, receivedOn: TODAY }, examiner: null, score: null })
  // ...as a download through the app, never a Drive link (owner, 2026-12-04), for whoever reads the student page
  for (const role of ['staf_akademik', 'pimpinan'] as const) {
    const res = await call(app, 'GET', student.tugasAkhir.document.url, { cookie: await cookieFor(app, role) })
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringContaining('Tugas%20akhir.pdf')])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fakeDrive.uploads.at(-1)!.bytes)
  }
  expect((await call(app, 'GET', student.tugasAkhir.document.url, { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
})

test('refused before the magang passed, and for D1 and D2', async () => {
  const s = await backWithLaporan({ scores: { ujianLaporanScore: null } })
  expect(await error(await send(s.profileId))).toEqual([409, 'MAGANG_BELUM_LULUS'])
  expect((await magangNilai(s.profileId, { ujianLaporanScore: 0 })).status).toBe(200)
  expect(await error(await send(s.profileId))).toEqual([409, 'MAGANG_BELUM_LULUS'])
  // Every refusal comes before the file goes to Drive
  expect(fakeDrive.uploads.map((u) => u.name)).toEqual(['24FBS1001 - Ayu - D3 FBS - Laporan akhir.pdf'])

  for (const [nim, level] of [['24FBS1002', 'd1'], ['24FBS1003', 'd2']] as const) {
    const other = await backWithLaporan({ nim, level })
    expect(await error(await send(other.profileId))).toEqual([409, 'TUGAS_AKHIR_TIDAK_ADA'])
    expect(await error(await nilai(other.profileId, { examinerId: (await makeDosen()).id }))).toEqual([409, 'TUGAS_AKHIR_TIDAK_ADA'])
    const student = await (await call(app, 'GET', `/api/students/${other.profileId}`, { cookie: await cookieFor(app) })).json()
    expect(student.tugasAkhir).toBeNull()
  }
  // Not a PDF
  const s2 = await backWithLaporan({ nim: '24FBS1004' })
  expect(await error(await send(s2.profileId, new File([PDF], 'ta.docx')))).toEqual([415, 'FILE_TYPE_NOT_ALLOWED'])
})

test('penguji then nilai: staff pick the penguji, who gives their own nilai on the dosen page', async () => {
  const s = await backWithLaporan()
  // Nilai only once the document is in
  expect(await error(await nilai(s.profileId, { score: 80 }))).toEqual([409, 'TUGAS_AKHIR_BELUM_ADA'])
  expect((await send(s.profileId)).status).toBe(200)
  expect(await error(await nilai(s.profileId, { score: 80 }))).toEqual([409, 'PENGUJI_BELUM_ADA'])
  const staff = (await makeStudent({ nim: '24FBS1009', jurusan: 'FBS', level: 'd1' })).userId
  expect(await error(await nilai(s.profileId, { examinerId: staff }))).toEqual([400, 'NOT_A_LECTURER'])

  const penguji = await makeDosen({ name: 'Bu Penguji TA' })
  const res = await nilai(s.profileId, { examinerId: penguji.id })
  expect([res.status, await res.json()]).toMatchObject([200, { examiner: { id: penguji.id, name: 'Bu Penguji TA' }, score: null }])

  // The penguji sees the student with the document, and saves their own nilai
  const cookie = await loginAs(app, penguji)
  const list = await (await call(app, 'GET', '/api/me/nilai-students', { cookie })).json()
  // Both documents, downloaded through the API, for any dosen the student is listed for (owner, 2026-12-04)
  expect(list.items).toMatchObject([{ id: s.profileId, pembimbing: false, penguji: false, pengujiTugasAkhir: true, laporan: { url: `/api/me/nilai-students/${s.profileId}/laporan` }, tugasAkhirScore: null,
    tugasAkhir: { name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', url: `/api/me/nilai-students/${s.profileId}/tugas-akhir`, receivedOn: TODAY } }])
  const ta = await call(app, 'GET', `/api/me/nilai-students/${s.profileId}/tugas-akhir`, { cookie })
  expect([ta.status, ta.headers.get('content-type'), ta.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringContaining('Tugas%20akhir.pdf')])
  const own = await call(app, 'PATCH', '/api/me/nilai', { cookie, json: { studentProfileId: s.profileId, tugasAkhirScore: 82.5 } })
  expect(own.status).toBe(200)
  expect(await taOf(s.profileId)).toMatchObject({ score: '82.50', scoredById: penguji.id })
  // One audit row per save: the penguji staff picked, then the penguji's nilai
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.nilai_saved')).orderBy(auditLogs.id)
  expect(logs.map((l) => [l.entityType, l.entityId, l.actorId === penguji.id, l.after])).toEqual([
    ['student', s.profileId, false, { examinerId: penguji.id }], ['student', s.profileId, true, { score: 82.5 }]])
  // The penguji tugas akhir gives no other nilai
  expect((await call(app, 'PATCH', '/api/me/nilai', { cookie, json: { studentProfileId: s.profileId, magangScore: 50 } })).status).toBe(404)

  // Another dosen (the pembimbing too) can't give it, and learns nothing
  const other = await loginAs(app, await makeDosen())
  for (const c of [other, await loginAs(app, s.pembimbing)]) {
    expect((await call(app, 'PATCH', '/api/me/nilai', { cookie: c, json: { studentProfileId: s.profileId, tugasAkhirScore: 10 } })).status).toBe(404)
  }
  expect(await (await call(app, 'GET', '/api/me/nilai-students', { cookie: other })).json()).toMatchObject({ items: [] })
  expect((await taOf(s.profileId)).score).toBe('82.50')
  // Staff can fix it, and the student page reads it back
  expect(await (await nilai(s.profileId, { score: 0 })).json()).toMatchObject({ score: 0 })
})

test('locked once Lulus: only the file is replaced', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const penguji = await makeDosen()
  expect((await nilai(s.profileId, { examinerId: penguji.id, score: 80 })).status).toBe(200)
  await setStatus(s.profileId, 'lulus')
  expect(await error(await nilai(s.profileId, { score: 70 }))).toEqual([409, 'NILAI_TERKUNCI'])
  expect(await error(await nilai(s.profileId, { examinerId: (await makeDosen()).id }))).toEqual([409, 'NILAI_TERKUNCI'])
  expect((await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, penguji), json: { studentProfileId: s.profileId, tugasAkhirScore: 70 } })).status).toBe(409)
  expect(await error(await post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId }))).toEqual([409, 'NOT_STUDYING'])
  expect(await (await send(s.profileId)).json()).toEqual({ outcome: 'ganti_file' })
})

test('undo: refused while a nilai is given; without one the document goes to the trash', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  expect((await nilai(s.profileId, { examinerId: (await makeDosen()).id, score: 70 })).status).toBe(200)
  const undo = () => post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId })
  expect(await error(await undo())).toEqual([409, 'NILAI_ADA'])
  // The penguji stays with the entry, ready for the right document
  expect((await nilai(s.profileId, { score: null })).status).toBe(200)
  expect((await undo()).status).toBe(204)
  expect(await taOf(s.profileId)).toMatchObject({ driveId: null, name: null, receivedOn: null, receivedAt: null })
  expect(fakeDrive.trashed).toEqual(['drive-2'])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'tugas_akhir.undone'))).toHaveLength(1)
  // Without a penguji either, nothing is left of it
  expect((await nilai(s.profileId, { examinerId: null })).status).toBe(200)
  expect(await taOf(s.profileId)).toBeUndefined()
  // Nothing to undo
  expect(await error(await undo())).toEqual([409, 'TUGAS_AKHIR_BELUM_ADA'])

  const t = await backWithLaporan({ nim: '24FBS1002' })
  expect((await send(t.profileId)).status).toBe(200)
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: t.profileId })).status).toBe(204)
  expect(await taOf(t.profileId)).toBeUndefined()
})

test('guards: Mulai magang and Urungkan unggah laporan wait for Urungkan unggah tugas akhir', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  // Reachable only once staff change the nilai magang to failing, which opens Mulai magang again
  expect((await magangNilai(s.profileId, { magangScore: 0 })).status).toBe(200)
  const start = await post('/api/magang/start', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, supervisorId: (await makeDosen()).id })
  expect((await start.json()).skipped).toMatchObject([{ id: s.profileId, reason: 'TUGAS_AKHIR_ADA' }])
  expect((await magangNilai(s.profileId, { magangScore: null, ujianLaporanScore: null })).status).toBe(200)
  expect(await error(await post('/api/magang/laporan/undo', { studentProfileId: s.profileId }))).toEqual([409, 'TUGAS_AKHIR_ADA'])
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
  // The D2 laporan holds the D3 tugas akhir up
  expect((await magangNilai(d3, { magangScore: null, ujianLaporanScore: null })).status).toBe(200)
  expect(await error(await post('/api/magang/laporan/undo', { studentProfileId: d2 }))).toEqual([409, 'LANGKAH_BERUBAH'])
  // Through the D3 entry too: the laporan came in before the D3 entry began, so a new file replaces it instead
  const undoD3 = await post('/api/magang/laporan/undo', { studentProfileId: d3 })
  expect([undoD3.status, (await undoD3.json()).error.message]).toEqual([409, expect.stringContaining('setelah laporan ini diterima, jadi unggahannya tidak bisa diurungkan. Bila filenya salah, unggah yang benar untuk menggantinya.')])
  // Urungkan lanjut program would lose the tugas akhir
  const cancel = await call(app, 'POST', `/api/students/${d3}/cancel-continue`, { cookie: await cookieFor(app) })
  expect(await error(cancel)).toEqual([409, 'TUGAS_AKHIR_ADA'])
  // A penguji alone goes with the entry
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: d3 })).status).toBe(204)
  expect((await nilai(d3, { examinerId: (await makeDosen()).id })).status).toBe(200)
  expect((await call(app, 'POST', `/api/students/${d3}/cancel-continue`, { cookie: await cookieFor(app) })).status).toBe(200)
  expect(await db.select().from(tugasAkhir)).toEqual([])
})

test('graduateWithNilai gives a D3 its tugas akhir through the API before Luluskan', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await form('/api/magang/laporan', s.profileId, new File([PDF], 'laporan.pdf'))).status).toBe(200)
  await graduateWithNilai(app, s.profileId)
  expect(await taOf(s.profileId)).toMatchObject({ score: '80.00', name: '24FBS1001 - Test User - D3 FBS - Tugas akhir.pdf' })
})

// The Magang page's Tugas akhir list, the Nilai filter and the siap diluluskan count (the list's Laporan diterima + Nilai lulus)
const idsOf = async (query: string) => ((await (await call(app, 'GET', `/api/students?${query}`, { cookie: await cookieFor(app) })).json()) as { items: { id: string }[] }).items.map((i) => i.id)

test('Tugas akhir list: a D3 with the laporan in and no tugas akhir document, until the document comes in', async () => {
  const d3 = await backWithLaporan({ nim: '24FBS1001' })
  const d1 = await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  expect(await idsOf('magang=tugas_akhir')).toEqual([d3.profileId])
  expect(await idsOf('magang=menunggu_lunas')).toEqual([d1.profileId])
  // A penguji alone is no document
  expect((await nilai(d3.profileId, { examinerId: (await makeDosen()).id })).status).toBe(200)
  expect(await idsOf('magang=tugas_akhir')).toEqual([d3.profileId])
  expect((await send(d3.profileId)).status).toBe(200)
  expect(await idsOf('magang=tugas_akhir')).toEqual([])
  expect((await idsOf('magang=menunggu_lunas')).sort()).toEqual([d1.profileId, d3.profileId].sort())
  // The list's own Excel file is known
  expect((await call(app, 'GET', '/api/students/export?magang=tugas_akhir', { cookie: await cookieFor(app) })).status).toBe(200)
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
  const examinerId = (await makeDosen()).id
  expect((await nilai(s.profileId, { examinerId, score: 0 })).status).toBe(200)
  expect(await idsOf('nilai=gagal')).toEqual([s.profileId])
  expect((await nilai(s.profileId, { score: 80 })).status).toBe(200)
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

test('the nilai import takes a nilai tugas akhir for a D3 with the document and its penguji, and refuses it elsewhere', async () => {
  const HEAD = ['NIM', 'Program', 'Nilai magang', 'Dosen penguji laporan magang', 'Nilai ujian laporan magang', 'Nilai tugas akhir']
  const imp = async (rows: (string | null)[][], dryRun = false) => upload(app, `/api/magang/nilai/import${dryRun ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file: await sheetFile([HEAD, ...rows]) })
  await backWithLaporan({ nim: '24FBS1002', level: 'd1' })
  await backWithLaporan({ nim: '24FBS1003' })
  const noPenguji = await backWithLaporan({ nim: '24FBS1004' })
  expect((await send(noPenguji.profileId)).status).toBe(200)
  const ok = await backWithLaporan({ nim: '24FBS1001' })
  expect((await send(ok.profileId)).status).toBe(200)
  expect((await nilai(ok.profileId, { examinerId: (await makeDosen()).id })).status).toBe(200)
  const bad = await imp([['24FBS1002', 'D1', null, null, null, '80'], ['24FBS1003', 'D3', null, null, null, '80'], ['24FBS1004', 'D3', null, null, null, '80'], ['24FBS1001', 'D3', null, null, null, '85,5']])
  expect(bad.status).toBe(422)
  expect(((await bad.json()) as { error: { details: { errors: { row: number; column?: string }[] } } }).error.details.errors.map((e) => [e.row, e.column])).toEqual([[2, 'Nilai tugas akhir'], [3, 'Nilai tugas akhir'], [4, 'Nilai tugas akhir']])
  expect((await taOf(ok.profileId)).score).toBeNull()
  // Empty cell: unchanged; the valid row alone goes in
  const good = await imp([['24FBS1001', 'D3', null, null, null, '85,5'], ['24FBS1002', 'D1', '60', null, null, null]])
  expect([good.status, await good.json()]).toEqual([200, { imported: 2 }])
  expect((await taOf(ok.profileId)).score).toBe('85.50')
  expect((await imp([['24FBS1001', 'D3', null, null, null, null]])).status).toBe(422)
})

test('Program edit to a level with no tugas akhir: refused while the document is in; a penguji alone goes with it', async () => {
  const s = await backWithLaporan()
  expect((await send(s.profileId)).status).toBe(200)
  const toD2 = async () => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { level: 'd2' } })
  expect(await error(await toD2())).toEqual([409, 'TUGAS_AKHIR_ADA'])
  // Urungkan unggah tugas akhir leaves the penguji, which the change then removes
  expect((await nilai(s.profileId, { examinerId: (await makeDosen()).id })).status).toBe(200)
  expect((await post('/api/magang/tugas-akhir/undo', { studentProfileId: s.profileId })).status).toBe(204)
  expect((await toD2()).status).toBe(200)
  expect(await taOf(s.profileId)).toBeUndefined()
})
