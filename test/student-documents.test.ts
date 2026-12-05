import JSZip from 'jszip'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { examGrades, magang } from '../src/modules/magang/schema.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, makeCourse, makeStudent, makeTerm, ownerDb, tookCourse } from './helpers.ts'
import { gradeAll, makeCandidate, passTugasAkhir } from './graduation-helpers.ts'

// Dokumen kelulusan of a Lulus program: transkrip nilai, sertifikat kelulusan and sertifikat Cambridge, as .docx or .pdf

const app = createApp()

// Lulus today: 1 Desember 2026 WITA
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00+08:00') })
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
const wordText = async (res: Response) => (await JSZip.loadAsync(new Uint8Array(await res.arrayBuffer()))).file('word/document.xml')!.async('string')

test('the sertifikat kelulusan downloads as Word, named by NIM, with the name, program and Lulus date', async () => {
  const s = await lulus()
  const res = await download(s.profileId, 'sertifikat-kelulusan', 'docx')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  expect(res.headers.get('content-disposition')).toBe(`attachment; filename="sertifikat-kelulusan-${s.nim}.docx"`)
  const xml = await wordText(res)
  for (const text of ['SERTIFIKAT KELULUSAN', 'Ṇyoman Ayu', `NIM ${s.nim}`, 'D1', '1 Desember 2026']) expect(xml).toContain(text)
})

test('the sertifikat Cambridge is the same page with its own title, and downloads as PDF', async () => {
  const s = await lulus()
  expect(await wordText(await download(s.profileId, 'sertifikat-cambridge', 'docx'))).toContain('SERTIFIKAT CAMBRIDGE')
  const pdf = await download(s.profileId, 'sertifikat-cambridge', 'pdf')
  expect(pdf.status).toBe(200)
  expect(pdf.headers.get('content-type')).toBe('application/pdf')
  expect(pdf.headers.get('content-disposition')).toBe(`attachment; filename="sertifikat-cambridge-${s.nim}.pdf"`)
  expect(Buffer.from(new Uint8Array(await pdf.arrayBuffer()).subarray(0, 5)).toString()).toBe('%PDF-')
})

test('the transkrip lists the counted nilai per semester, the magang with its SKS and one nilai, and the download is audited', async () => {
  const s = await lulus()
  // Three dosen with results 80, 82 and 83 (makeCandidate graded all three 80): the line shows their average, 81.67
  const [m] = await db.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, s.profileId))
  for (const [role, v] of [['penguji_1', '82'], ['penguji_2', '83']] as const) {
    await db.update(examGrades).set({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v }).where(and(eq(examGrades.magangId, m.id), eq(examGrades.role, role)))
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
  for (const text of ['TRANSKRIP NILAI', 'Ṇyoman Ayu', s.nim, 'Ganjil 2025/2026', 'Genap 2025/2026', 'MK101', 'MK102', '65,5', '77', 'Semester 2 · Magang', 'Nilai ujian laporan magang', '>600<', '>81,67<']) expect(xml).toContain(text)
  expect(xml).not.toContain('>41<')
  expect(xml).not.toContain('Nilai magang')
  expect(xml).not.toContain('>80<')
  const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.document_downloaded'), eq(auditLogs.entityId, s.profileId)))
  expect(audit.map((a) => a.after)).toEqual([{ document: 'transkrip', format: 'docx' }])
  expect((await download(s.profileId, 'transkrip', 'pdf')).status).toBe(200)
})

test('a retake of an earlier semester\'s course in the same term gets its own semester heading', async () => {
  const s = await lulus()
  const term = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  // MK401 belongs to semester 1 (a retake in a younger kelas's class), MK402 to the student's semester 3; MK401 sorts first
  const retake = await tookCourse(s.profileId, { courseId: (await makeCourse('MK401')).id, termId: term.id, score: 70 })
  const own = await tookCourse(s.profileId, { courseId: (await makeCourse('MK402')).id, termId: term.id, score: 75 })
  await db.update(classOfferings).set({ semester: 3 }).where(eq(classOfferings.id, own.offeringId))
  expect(retake.offeringId).not.toBe(own.offeringId)
  const xml = await wordText(await download(s.profileId, 'transkrip', 'docx'))
  expect(xml).toContain('Semester 1 · Ganjil 2025/2026')
  expect(xml).toContain('Semester 3 · Ganjil 2025/2026')
})

test('an earlier program\'s transkrip leaves out the classes of the program that came after it', async () => {
  const d1 = await lulus()
  await tookCourse(d1.profileId, { courseId: (await makeCourse('MK201')).id, termId: (await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })).id, score: 80 })
  const d2 = await makeStudent({ nim: d1.nim, userId: d1.userId, jurusan: 'FBS', level: 'd2', intakeYear: 2027, statusSince: '2027-01-01' })
  await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d1.profileId} where id = ${d2.profileId}`)
  await tookCourse(d2.profileId, { courseId: (await makeCourse('MK301')).id, termId: (await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })).id, score: 70 })
  const xml = await wordText(await download(d1.profileId, 'transkrip', 'docx'))
  expect(xml).toContain('MK201')
  expect(xml).not.toContain('MK301')
})

test('only a Lulus program has documents, only Staf Akademik downloads them, and only the three named documents exist', async () => {
  const inHouse = await makeStudent({ nim: '24FBS9901', jurusan: 'FBS', level: 'd1' })
  const refused = await download(inHouse.profileId, 'transkrip', 'pdf')
  expect(refused.status).toBe(409)
  expect((await refused.json()).error.code).toBe('BELUM_LULUS')
  const s = await lulus()
  expect((await download(s.profileId, 'transkrip', 'pdf', 'pimpinan')).status).toBe(403)
  expect((await download(s.profileId, 'ijazah', 'pdf')).status).toBe(422)
  expect((await download(s.profileId, 'transkrip', 'html')).status).toBe(422)
  expect((await download('00000000-0000-4000-8000-000000000000', 'transkrip', 'pdf')).status).toBe(404)
})

const semesterOf = (offeringId: string, semester: number) => db.update(classOfferings).set({ semester }).where(eq(classOfferings.id, offeringId))

test('a D1 transkrip puts Semester 2 · Magang after its classes, with no tugas akhir', async () => {
  const s = await lulus()
  const term = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK501')).id, termId: term.id, score: 70 })
  const xml = await wordText(await download(s.profileId, 'transkrip', 'docx'))
  expect(xml.indexOf('Semester 1 ·')).toBeGreaterThan(-1)
  expect(xml.indexOf('Semester 2 · Magang')).toBeGreaterThan(xml.indexOf('Semester 1 ·'))
  expect(xml).not.toContain('Nilai tugas akhir')
  expect(xml).not.toContain('Magang dan tugas akhir')
})

test('a D3 transkrip puts the carried D2 magang in semester 4 and the tugas akhir last in semester 6', async () => {
  const d2 = await makeStudent({ nim: '24FBS9950', jurusan: 'FBS', level: 'd2', name: 'Ketut' })
  await makeCandidate({ profileId: d2.profileId, laporanOn: '2026-10-05' })
  const d3 = await makeStudent({ nim: '24FBS9950', userId: d2.userId, jurusan: 'FBS', level: 'd3', intakeYear: 2026, statusSince: '2026-11-15' })
  await ownerDb.execute(sql`update student_profiles set previous_profile_id = ${d2.profileId} where id = ${d3.profileId}`)
  const [t1, t2] = [await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true }), await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })]
  await semesterOf((await tookCourse(d2.profileId, { courseId: (await makeCourse('MK601')).id, termId: t1.id, score: 70 })).offeringId, 2)
  await semesterOf((await tookCourse(d3.profileId, { courseId: (await makeCourse('MK602')).id, termId: t2.id, score: 75 })).offeringId, 5)
  await makeCandidate({ profileId: d3.profileId })
  await passTugasAkhir(d3.profileId)
  await gradeAll(d3.profileId, 'tugas_akhir', 82.5)
  const xml = await wordText(await download(d3.profileId, 'transkrip', 'docx'))
  const at = ['Semester 2 ·', 'Semester 4 · Magang', 'Semester 5 ·', 'Semester 6 · Tugas akhir'].map((h) => xml.indexOf(h))
  expect(at.every((i) => i > -1)).toBe(true)
  expect(at).toEqual([...at].sort((a, b) => a - b))
  for (const text of ['Nilai ujian laporan magang', '>900<', 'Nilai tugas akhir', '>4<', '>82,5<']) expect(xml).toContain(text)
  expect(xml).not.toContain('Nilai magang')
})
