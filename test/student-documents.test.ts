import JSZip from 'jszip'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { examGrades, magang } from '../src/modules/magang/schema.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { fallbackAcademicYear } from '../src/modules/students/documents.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { aspectColumns, call, cookieFor, makeCourse, makePackage, makeStudent, makeTerm, ownerDb, sheetFile, tookCourse, upload } from './helpers.ts'
import { transkripOf } from '../src/modules/students/transkrip.ts'
import { gradeAll, makeCandidate, passTugasAkhir } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// Dokumen kelulusan of a Lulus program: transkrip nilai (SPI's template) and sertifikat kelulusan, as .docx or .pdf

const app = createApp()

// Lulus today: 1 Desember 2026 WITA (a test that moves the clock gets it back here)
const TODAY = new Date('2026-12-01T10:00:00+08:00')
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
})
beforeEach(() => {
  vi.setSystemTime(TODAY)
})
afterAll(() => {
  vi.useRealTimers()
})

let nim = 9000
async function lulus() {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: 'Ṇyoman Ayu' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  return { ...s, nim: `24FBS${nim}` }
}
const download = async (profileId: string, document: string, format: string, role: 'staf_akademik' | 'pimpinan' = 'staf_akademik') =>
  call(app, 'GET', `/api/students/${profileId}/documents/${document}?format=${format}`, { cookie: await cookieFor(app, role) })
// The body and the page footer (the letterhead) of a Word download
const wordText = async (res: Response) => {
  const zip = await JSZip.loadAsync(new Uint8Array(await res.arrayBuffer()))
  const parts = zip.file(/^word\/(document|footer\d*)\.xml$/).sort((a, b) => a.name.localeCompare(b.name))
  return (await Promise.all(parts.map((f) => f.async('string')))).join('')
}
const code = async (res: Response) => [res.status, (await res.json()).error?.code]
// Pengaturan saved once (by Admin Sistem), as a transkrip download needs, with `over` changed
async function savePengaturan(over: Record<string, unknown> = {}) {
  const cookie = await cookieFor(app, 'admin_sistem')
  const { confirmedAt: _, lastCertificate: __, ...current } = await (await call(app, 'GET', '/api/settings', { cookie })).json()
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: { ...current, ...over } })).status).toBe(200)
}
const nextNumber = async () => (await (await call(app, 'GET', '/api/settings', { cookie: await cookieFor(app, 'staf_akademik') })).json()).nextCertificateNumber
const numberOf = async (profileId: string) => defined((await db.select({ n: studentProfiles.certificateNumber }).from(studentProfiles).where(eq(studentProfiles.id, profileId)))[0]).n
// Each text found after the one before it
const inOrder = (xml: string, texts: string[]) => {
  let from = 0
  for (const t of texts) {
    const at = xml.indexOf(t, from)
    expect(at, `${t} after ${xml.slice(Math.max(0, from - 80), from)}`).toBeGreaterThan(-1)
    from = at + t.length
  }
}

test('the sertifikat kelulusan downloads as Word, named by NIM, with the name, program and Lulus date', async () => {
  const s = await lulus()
  const res = await download(s.profileId, 'sertifikat-kelulusan', 'docx')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  expect(res.headers.get('content-disposition')).toBe(`attachment; filename="sertifikat-kelulusan-${s.nim}.docx"`)
  const xml = await wordText(res)
  for (const text of ['SERTIFIKAT KELULUSAN', 'Ṇyoman Ayu', `NIM ${s.nim}`, 'D1', '1 Desember 2026']) expect(xml).toContain(text)
})

test('sertifikat-cambridge is gone', async () => {
  const s = await lulus()
  expect((await download(s.profileId, 'sertifikat-cambridge', 'pdf')).status).toBe(422)
})

test('transkrip refused until pengaturan is saved', async () => {
  const s = await lulus()
  expect(await code(await download(s.profileId, 'transkrip', 'pdf'))).toEqual([409, 'PENGATURAN_BELUM_DIKONFIRMASI'])
  expect(await numberOf(s.profileId)).toBeNull()
  expect(await nextNumber()).toBe(1)
  const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.document_downloaded'), eq(auditLogs.entityId, s.profileId)))
  expect(audit).toEqual([])
  expect((await download(s.profileId, 'sertifikat-kelulusan', 'pdf')).status).toBe(200)
})

test('after saving pengaturan the transkrip carries SPI fields and a stable number', async () => {
  await savePengaturan({ nextCertificateNumber: 2025 })
  await db.update(jurusan).set({ nameIndonesian: 'Tata Hidangan (Pelayanan)' }).where(eq(jurusan.code, 'FBS'))
  // Tahun Akademik: the term started on or before the Tanggal Kelulusan, not the one after it
  for (const [academicYear, kind, startedAt] of [[2025, 'genap', '2026-02-02'], [2026, 'ganjil', '2026-09-01']] as const) {
    const t = await makeTerm({ academicYear, kind })
    await db.update(terms).set({ startedAt: new Date(`${startedAt}T08:00:00+08:00`) }).where(eq(terms.id, t.id))
  }
  // Lulus on 10 Agustus 2026: angkatan 24, a D3 with its magang and tugas akhir graded
  vi.setSystemTime(new Date('2026-08-10T10:00:00+08:00'))
  const s = await makeStudent({ nim: '1666.24.07.2023', jurusan: 'FBS', level: 'd3', intakeYear: 2024, statusSince: '2024-08-01', name: 'Putu Bagus Okan Mahagangga', birthPlace: 'Denpasar', birthDate: '2005-07-16' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-05-04' })
  await passTugasAkhir(s.profileId)
  vi.setSystemTime(TODAY)
  const course = await makeCourse('MK701', 2)
  await db.update(courses).set({ name: 'Food and Beverage Service 1', nameIndonesian: 'Tata Hidangan 1' }).where(eq(courses.id, course.id))
  await tookCourse(s.profileId, { courseId: course.id, termId: (await makeTerm({ academicYear: 2024, kind: 'ganjil', closed: true })).id, score: 88.24 })

  const res = await download(s.profileId, 'transkrip', 'docx')
  expect(res.status).toBe(200)
  const xml = await wordText(res)
  inOrder(xml, [
    'Tahun Akademik', '2025/2026', 'TRANSKRIP NILAI', 'No Sertifikat', '2025/SPI-24/TD3/VIII/2026', 'Nama', 'Putu Bagus Okan Mahagangga', 'Nomor Induk', '1666.24.07.2023',
    'Tempat/Tanggal Lahir', 'Denpasar, 16 Juli 2005', 'Program', 'Tingkat Utama Tiga Tahun', 'Jurusan', 'Perhotelan', 'Bidang Studi', 'Tata Hidangan (Pelayanan)',
    'Tanggal Kelulusan', '10 Agustus 2026',
    '>No<', 'Mata Kuliah / Lecture', '>Kredit<', '>Angka<', '>Huruf<', '>K.N<',
    // 88.24 rounds to 88.2, an A- (3.75): K.N 7.5; the magang and tugas akhir at 80, a B (3)
    '>Tata Hidangan 1<', '>Food and Beverage Service 1<', '>88.2<', '>A-<', '>7.5<',
    '>Praktek Kerja Lapangan<', '>On The Job Training<', '>900<', '>80<', '>B<', '>2700<',
    '>Tugas Akhir<', '>Final Paper<', '>12<',
    // 2719.5 / 906 = 3.0016...
    'TOTAL', '>906<', '>2719.5<', 'IPK (Indeks Prestasi Kumulatif)  3.00',
    'Mengetahui,', 'Hadi Suyatno, SE', 'Direktur', 'Director', 'Denpasar, 10 Agustus 2026', 'Sekolah Perhotelan Internasional (SPI)', 'International Hotel School',
    'Ni Made Rai Yeni, S.Fil.H', 'Kepala Bidang Pendidikan dan Pelatihan', 'Head of Education and Training Division',
    'LEMBAGA PELATIHAN KERJA SEKOLAH PERHOTELAN INTERNASIONAL (SPI)', 'Ijin Operasional No. : 321/11/2972/DT/DPMPTSP/2019', 'Operational License Number : 321/11/2972/DT/DPMPTSP/2019',
  ])
  expect(xml).not.toContain('88.24')
  expect(await numberOf(s.profileId)).toBe(2025)
  expect(await nextNumber()).toBe(2026)
  const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.document_downloaded'), eq(auditLogs.entityId, s.profileId)))
  expect(audit.map((a) => a.after)).toEqual([{ document: 'transkrip', format: 'docx', certificateNumber: 2025 }])
  // The download is a row about the student, so Riwayat lists it with the number
  const riwayat = await (await call(app, 'GET', `/api/students/${s.profileId}/changes`, { cookie: await cookieFor(app, 'staf_akademik') })).json()
  const row = riwayat.items.find((i: { action: string }) => i.action === 'student.document_downloaded')
  expect(row.changes).toContainEqual({ field: 'certificateNumber', from: null, to: 2025 })

  // A second download (as PDF) keeps the number
  const pdf = await download(s.profileId, 'transkrip', 'pdf')
  expect(pdf.status).toBe(200)
  expect(pdf.headers.get('content-disposition')).toBe('attachment; filename="transkrip-1666.24.07.2023.pdf"')
  expect(await wordText(await download(s.profileId, 'transkrip', 'docx'))).toContain('2025/SPI-24/TD3/VIII/2026')
  expect(await numberOf(s.profileId)).toBe(2025)
  expect(await nextNumber()).toBe(2026)
  // The text is the one first printed, even after the angkatan changes (owner, 2026-12-08)
  await db.update(studentProfiles).set({ angkatan: 25 }).where(eq(studentProfiles.id, s.profileId))
  expect(await wordText(await download(s.profileId, 'transkrip', 'docx'))).toContain('2025/SPI-24/TD3/VIII/2026')
})

// SAK-70 (owner, 2026-12-13): a kurikulum semester the chain attended no class in counts, course by course, until its
// nilai sebelum sistem is in, also for a chain from before the system; the import stays open to a Lulus entry with no number
test('a kurikulum course never taken here, with no nilai sebelum sistem, keeps the transkrip from a number until it is imported', async () => {
  await savePengaturan()
  const s = await lulus()
  const mk = await makeCourse('MK101')
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [mk.id] })
  expect(await transkripOf(db, s.profileId)).toMatchObject({ missing: 1, notTaken: [{ code: 'MK101', semester: 1 }] })
  expect(await code(await download(s.profileId, 'transkrip', 'pdf'))).toEqual([409, 'TRANSKRIP_BELUM_LENGKAP'])
  expect(await numberOf(s.profileId)).toBeNull()

  const importPrior = async (score: number) => upload(app, '/api/students/prior-grades/import', {
    cookie: await cookieFor(app, 'staf_akademik'), file: await sheetFile([['NIM', 'Program', 'Kode mata kuliah', 'Semester', 'Nilai'], [s.nim, 'D1', 'MK101', 1, score]]),
  })
  expect((await importPrior(85)).status).toBe(200)
  expect((await transkripOf(db, s.profileId)).missing).toBe(0)
  expect((await download(s.profileId, 'transkrip', 'pdf')).status).toBe(200)
  expect(await numberOf(s.profileId)).toBe(1)
  // Once the number is given, the transkrip stays as printed
  expect(await code(await importPrior(90))).toEqual([409, 'NILAI_TERKUNCI'])
})

test('a transkrip with a nilai missing is refused and takes no number', async () => {
  await savePengaturan()
  const s = await lulus()
  // A Lulus from before the nilai ujian laporan magang (the old laporan upload): its exam has no average
  const m = firstRow(await db.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, s.profileId)))
  await ownerDb.delete(examGrades).where(eq(examGrades.magangId, m.id))
  expect(await code(await download(s.profileId, 'transkrip', 'pdf'))).toEqual([409, 'TRANSKRIP_BELUM_LENGKAP'])
  expect(await numberOf(s.profileId)).toBeNull()
  expect(await nextNumber()).toBe(1)
  expect(await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.document_downloaded'), eq(auditLogs.entityId, s.profileId)))).toEqual([])
})

test('empty birth fields print a dash', async () => {
  await savePengaturan()
  const s = await makeStudent({ nim: '24FBS9800', jurusan: 'FBS', level: 'd1', birthPlace: null, birthDate: null })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  const xml = await wordText(await download(s.profileId, 'transkrip', 'docx'))
  const dash = /Tempat\/Tanggal Lahir<\/w:t>(?:(?!<\/w:tr>).)*<w:t(?: [^>]*)?>-<\/w:t>/
  expect(xml).toMatch(dash)
  // Only one of the two filled: still a dash, never "Denpasar, -"
  const half = await makeStudent({ nim: '24FBS9801', jurusan: 'FBS', level: 'd1', birthPlace: 'Denpasar', birthDate: null })
  await makeCandidate({ profileId: half.profileId, laporanOn: '2026-10-05' })
  const halfXml = await wordText(await download(half.profileId, 'transkrip', 'docx'))
  expect(halfXml).toMatch(dash)
  expect(halfXml).not.toContain('Denpasar, -')
  // No term started by the Tanggal Kelulusan (1 Desember 2026): its own academic year, July to June; no Indonesian jurusan name: its name
  inOrder(xml, ['Tahun Akademik', '2026/2027', 'TRANSKRIP NILAI', 'Bidang Studi', 'F&amp;B Service + Bar &amp; Barista'])
})

// SPI's sample transkrip (D3 FBS, 2025): 19 mata kuliah of 2 SKS, the magang and the tugas akhir
const SPI_SAMPLE: [string, string, number][] = [
  ['Bahasa Inggris 1', 'English for Tourism 1', 88.2], ['Bahasa Inggris 2', 'English for Tourism 2', 78.2], ['Bahasa Inggris FBS', 'English for FBS', 81.2],
  ['BAR 1', 'BAR 1', 89.9], ['BAR 2', 'BAR 2', 92], ['Tata Hidangan 1', 'Food and Beverage Service 1', 80.8], ['Tata Hidangan 2', 'Food and Beverage Service 2', 92],
  ['Pembinaan Sikap dan Profesi', 'Attitude and Professionalism Training', 78.5], ['Pengetahuan Kapal Pesiar', 'Cruise Knowledge', 88.2],
  ['Manajemen Hotel 1', 'Hotel Management 1', 78.2], ['Manajemen Hotel 2', 'Hotel Management 2', 79], ['Akuntansi Hotel 1', 'Hotel Accounting 1', 78.2],
  ['Akuntansi Hotel 2', 'Hotel Accounting 2', 80], ['Pengetahuan Umum Hotel Industri', 'General Knowledge Hotel Industry', 92], ['Bahasa Mandarin 1', 'Mandarin Language 1', 81.3],
  ['Bahasa Mandarin 2', 'Mandarin Language 2', 81.3], ['Kewirausahaan 1', 'Entrepreneur 1', 92], ['Kewirausahaan 2', 'Entrepreneur 2', 75.6],
  ['Pengelolaan Pelayanan Prima', 'Management of Service Excellent', 80.6],
]
// Page objects in a PDF (pdfmake leaves object dictionaries uncompressed), not the /Pages tree
const pageCount = (pdf: Uint8Array) => Buffer.from(pdf).toString('latin1').match(/\/Type \/Page[^s]/g)?.length ?? 0

test('SPI\'s sample transkrip (21 rows) fits on one A4 page, with its totals', async () => {
  await savePengaturan()
  const s = await makeStudent({ nim: '1666.24.07.2023', jurusan: 'FBS', level: 'd3', intakeYear: 2024, statusSince: '2024-08-01', name: 'Putu Bagus Okan Mahagangga' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  await gradeAll(s.profileId, 'ujian_laporan', 90.2)
  await passTugasAkhir(s.profileId)
  await gradeAll(s.profileId, 'tugas_akhir', 93.7)
  const term = await makeTerm({ academicYear: 2024, kind: 'ganjil', closed: true })
  for (const [i, [id, en, score]] of SPI_SAMPLE.entries()) {
    const c = await makeCourse(`MK${String(i + 1).padStart(2, '0')}`, 2)
    await db.update(courses).set({ name: en, nameIndonesian: id }).where(eq(courses.id, c.id))
    await tookCourse(s.profileId, { courseId: c.id, termId: term.id, score })
  }
  inOrder(await wordText(await download(s.profileId, 'transkrip', 'docx')), ['>21.<', '>Final Paper<', 'TOTAL', '>942<', '>3514.5<', 'IPK (Indeks Prestasi Kumulatif)  3.73', 'Head of Education and Training Division'])
  const pdf = new Uint8Array(await (await download(s.profileId, 'transkrip', 'pdf')).arrayBuffer())
  expect(pageCount(pdf)).toBe(1)
})

test('without a started term the Tahun Akademik runs July to June', () => {
  expect(fallbackAcademicYear('2026-07-01')).toBe(2026)
  expect(fallbackAcademicYear('2026-12-31')).toBe(2026)
  expect(fallbackAcademicYear('2027-01-01')).toBe(2026)
  expect(fallbackAcademicYear('2027-06-30')).toBe(2026)
})

test('the transkrip lists the counted nilai in one list, the magang last with its SKS and one nilai, and the download is audited', async () => {
  await savePengaturan()
  const s = await lulus()
  // Three dosen with results 80, 82 and 83 (makeCandidate graded all three 80): the line shows their average 81.67 as 81.7
  const m = firstRow(await db.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, s.profileId)))
  for (const [role, v] of [['penguji_1', '82'], ['penguji_2', '83']] as const) {
    await db.update(examGrades).set(aspectColumns(role, v)).where(and(eq(examGrades.magangId, m.id), eq(examGrades.role, role)))
  }
  const [ganjil, genap] = [await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true }), await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })]
  const mk101 = (await makeCourse('MK101', 3)).id
  // MK101 taken twice: the first attempt (41) was replaced by the retake (77), so only 77 is on the transkrip
  await tookCourse(s.profileId, { courseId: mk101, termId: ganjil.id, score: 41 })
  await tookCourse(s.profileId, { courseId: mk101, termId: genap.id, score: 77 })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK102', 2)).id, termId: ganjil.id, score: 65.5 })
  const res = await download(s.profileId, 'transkrip', 'docx')
  expect(res.status).toBe(200)
  const xml = await wordText(res)
  // A course with no Indonesian name shows its name alone; the D1 ends with its magang (600 SKS), with no tugas akhir
  inOrder(xml, ['TRANSKRIP NILAI', 'Ṇyoman Ayu', s.nim, 'Tingkat Dasar Satu Tahun', '>1.<', '>Mata Kuliah MK101<', '>77<', '>B-<', '>8.25<', '>2.<', '>Mata Kuliah MK102<', '>65.5<', '>5.5<',
    '>3.<', '>Praktek Kerja Lapangan<', '>600<', '>81.7<', '>B<', '>1800<', 'TOTAL', '>605<', '>1813.75<', 'IPK (Indeks Prestasi Kumulatif)  3.00'])
  for (const gone of ['>41<', 'Final Paper', 'Semester', 'Nilai ujian laporan magang', '81,67']) expect(xml).not.toContain(gone)
  const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.document_downloaded'), eq(auditLogs.entityId, s.profileId)))
  expect(audit.map((a) => a.after)).toEqual([{ document: 'transkrip', format: 'docx', certificateNumber: 1 }])
  expect((await download(s.profileId, 'transkrip', 'pdf')).status).toBe(200)
})

test('an earlier program\'s transkrip leaves out the classes of the program that came after it', async () => {
  await savePengaturan()
  const d1 = await lulus()
  await tookCourse(d1.profileId, { courseId: (await makeCourse('MK201')).id, termId: (await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })).id, score: 80 })
  const d2 = await makeStudent({ nim: d1.nim, userId: d1.userId, jurusan: 'FBS', level: 'd2', intakeYear: 2027, statusSince: '2027-01-01' })
  await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d1.profileId} where id = ${d2.profileId}`)
  await tookCourse(d2.profileId, { courseId: (await makeCourse('MK301')).id, termId: (await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })).id, score: 70 })
  const xml = await wordText(await download(d1.profileId, 'transkrip', 'docx'))
  expect(xml).toContain('MK201')
  expect(xml).not.toContain('MK301')
})

test('only a Lulus program has documents, only Staf Akademik downloads them, and only the two named documents exist', async () => {
  const inHouse = await makeStudent({ nim: '24FBS9901', jurusan: 'FBS', level: 'd1' })
  // Not Lulus answers first, even before Pengaturan is saved
  expect(await code(await download(inHouse.profileId, 'transkrip', 'pdf'))).toEqual([409, 'BELUM_LULUS'])
  const s = await lulus()
  expect((await download(s.profileId, 'transkrip', 'pdf', 'pimpinan')).status).toBe(403)
  expect((await download(s.profileId, 'ijazah', 'pdf')).status).toBe(422)
  expect((await download(s.profileId, 'transkrip', 'html')).status).toBe(422)
  expect((await download('00000000-0000-4000-8000-000000000000', 'transkrip', 'pdf')).status).toBe(404)
})

const semesterOf = (offeringId: string, semester: number) => db.update(classOfferings).set({ semester }).where(eq(classOfferings.id, offeringId))

test('a D3 transkrip lists the classes of both programs by semester, then the carried D2 magang, then the tugas akhir', async () => {
  await savePengaturan()
  const d2 = await makeStudent({ nim: '24FBS9950', jurusan: 'FBS', level: 'd2', name: 'Ketut' })
  await makeCandidate({ profileId: d2.profileId, laporanOn: '2026-10-05' })
  const d3 = await makeStudent({ nim: '24FBS9950', userId: d2.userId, jurusan: 'FBS', level: 'd3', intakeYear: 2026, statusSince: '2026-11-15' })
  await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d2.profileId} where id = ${d3.profileId}`)
  const [t1, t2] = [await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true }), await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })]
  // MK602 (semester 5) sorts after MK601 (semester 2) by semester, not by code: MK600 is in semester 5 too
  await semesterOf((await tookCourse(d2.profileId, { courseId: (await makeCourse('MK601')).id, termId: t1.id, score: 70 })).offeringId, 2)
  await semesterOf((await tookCourse(d3.profileId, { courseId: (await makeCourse('MK602')).id, termId: t2.id, score: 75 })).offeringId, 5)
  await semesterOf((await tookCourse(d3.profileId, { courseId: (await makeCourse('MK600')).id, termId: t2.id, score: 75 })).offeringId, 5)
  await makeCandidate({ profileId: d3.profileId })
  await passTugasAkhir(d3.profileId)
  await gradeAll(d3.profileId, 'tugas_akhir', 82.5)
  const xml = await wordText(await download(d3.profileId, 'transkrip', 'docx'))
  inOrder(xml, ['Tingkat Utama Tiga Tahun', 'MK601', 'MK600', 'MK602', 'Praktek Kerja Lapangan', '>900<', 'Tugas Akhir', 'Final Paper', '>4<', '>82.5<', 'TOTAL'])
  expect(xml).not.toContain('Nilai magang')
})
