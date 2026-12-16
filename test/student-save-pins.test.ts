import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { students } from '../src/modules/students/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { firstRow } from '../src/lib/rows.ts'
import { call, cookieFor, createUser, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, setStatus, sheetFile, statusAndCode, upload } from './helpers.ts'

// What a save to Ubah data mahasiswa answers, and in which order its refusals come, pinned before students/service.ts was
// split up (2026-12-17): the paths here had no test of their own

const app = createApp()
const save = async (id: string, json: object) => call(app, 'PATCH', `/api/students/${id}`, { cookie: await cookieFor(app), json })
const errorOf = async (res: Response) => [res.status, (await res.json()).error]
const versionOf = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()).version as string

test('a new email someone else has is refused', async () => {
  await createUser({ email: 'ambil@spi.test' })
  const s = await makeStudent({ nim: '26FBS3001', jurusan: 'FBS', level: 'd1' })
  expect(await errorOf(await save(s.profileId, { email: 'Ambil@spi.test' }))).toEqual([409, { code: 'EMAIL_TAKEN', message: 'Email sudah digunakan' }])
})

test('a jurusan or kelas that does not exist is refused', async () => {
  const s = await makeStudent({ nim: '26FBS3002', jurusan: 'FBS', level: 'd1' })
  expect(await errorOf(await save(s.profileId, { jurusanId: randomUUID() }))).toEqual([404, { code: 'JURUSAN_NOT_FOUND', message: 'Jurusan tidak ditemukan' }])
  expect(await errorOf(await save(s.profileId, { cohortId: randomUUID() }))).toEqual([404, { code: 'COHORT_NOT_FOUND', message: 'Kelas tidak ditemukan' }])
})

test('a kelas page that saw the student in a kelas they have since left says they have none', async () => {
  const k = await makeCohort({ level: 'd1' })
  const s = await makeStudent({ nim: '26FBS3003', jurusan: 'FBS', level: 'd1' })
  expect(await errorOf(await save(s.profileId, { phone: '081999999999', fromCohortId: k.id }))).toEqual([409, {
    code: 'STUDENT_CHANGED',
    message: 'Mahasiswa ini sudah tanpa kelas, bukan kelas yang tampil di halaman ini. Muat ulang halamannya, lalu ulangi bila masih perlu.',
  }])
})

test('a newer change no one made by hand is named as someone else\'s', async () => {
  const s = await makeStudent({ nim: '26FBS3004', jurusan: 'FBS', level: 'd1' })
  const version = await versionOf(s.profileId)
  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: s.profileId, after: { phone: '081111111111' }, ip: null })
  const [status, error] = await errorOf(await save(s.profileId, { phone: '082222222222', version }))
  expect([status, error.code]).toEqual([409, 'STUDENT_CHANGED'])
  expect(error.message).toMatch(/^Orang lain sudah mengubah data ini \(/)
})

test('missing birth fields are asked for before status and kelas together are refused', async () => {
  const k = await makeCohort({ level: 'd1' })
  const s = await makeStudent({ nim: '26FBS3005', jurusan: 'FBS', level: 'd1', birthPlace: null, birthDate: null })
  expect(await statusAndCode(await save(s.profileId, { phone: '081999999999', status: 'cuti', statusReason: 'Sakit', cohortId: k.id }))).toEqual([422, 'BIRTH_REQUIRED'])
  const t = await makeStudent({ nim: '26FBS3006', jurusan: 'FBS', level: 'd1' })
  expect(await statusAndCode(await save(t.profileId, { phone: '081999999999', status: 'cuti', statusReason: 'Sakit', cohortId: k.id }))).toEqual([400, 'STATUS_AND_KELAS'])
})

test('status and kelas together are refused before a newer change is looked for', async () => {
  const k = await makeCohort({ level: 'd1' })
  const s = await makeStudent({ nim: '26FBS3007', jurusan: 'FBS', level: 'd1' })
  const version = await versionOf(s.profileId)
  expect((await save(s.profileId, { status: 'cuti', statusReason: 'Sakit' })).status).toBe(200)
  expect(await statusAndCode(await save(s.profileId, { status: 'keluar', statusReason: 'Pindah', cohortId: k.id, version }))).toEqual([400, 'STATUS_AND_KELAS'])
})

test('a graduate\'s program is locked before a taken email is looked for', async () => {
  await createUser({ email: 'ambil@spi.test' })
  const s = await makeStudent({ nim: '26FBS3008', jurusan: 'FBS', level: 'd1' })
  await setStatus(s.profileId, 'lulus')
  expect(await statusAndCode(await save(s.profileId, { level: 'd2', email: 'ambil@spi.test' }))).toEqual([409, 'PROGRAM_LOCKED'])
})

test('half a kontak darurat is refused before the kelas is looked up', async () => {
  const s = await makeStudent({ nim: '26FBS3009', jurusan: 'FBS', level: 'd1' })
  expect(await statusAndCode(await save(s.profileId, { emergencyName: 'Ibu', cohortId: randomUUID() }))).toEqual([422, 'KONTAK_DARURAT_TIDAK_LENGKAP'])
})

test('a taken email is named before a taken NIK, and a taken NIK before a taken NIM', async () => {
  const other = await makeStudent({ nim: '26FBS3010', jurusan: 'FBS', level: 'd1', email: 'ambil@spi.test' })
  await db.update(students).set({ nik: '5171010101010001' }).where(eq(students.id, other.studentId))
  const s = await makeStudent({ nim: '26FBS3011', jurusan: 'FBS', level: 'd1' })
  // No kasir figures, so the NIM may move while kasir can't be asked
  await db.update(students).set({ paidAmount: null, totalFee: null }).where(eq(students.id, s.studentId))
  expect(await statusAndCode(await save(s.profileId, { email: 'ambil@spi.test', nik: '5171010101010001', nim: '26FBS3010' }))).toEqual([409, 'EMAIL_TAKEN'])
  expect(await statusAndCode(await save(s.profileId, { nik: '5171010101010001', nim: '26FBS3010' }))).toEqual([409, 'NIK_TAKEN'])
  expect(await statusAndCode(await save(s.profileId, { nim: '26FBS3010' }))).toEqual([409, 'NIM_TAKEN'])
})

test('one save of data diri and a new status writes one audit row with the fields before and after', async () => {
  const s = await makeStudent({ nim: '26FBS3012', jurusan: 'FBS', level: 'd1', name: 'Ayu', statusSince: '2026-08-01' })
  await db.update(students).set({ paidAmount: null, totalFee: null }).where(eq(students.id, s.studentId))
  const res = await save(s.profileId, { name: 'Ayu Lestari', phone: '0811 2222 3333', nim: ' 26fbs3099 ', status: 'cuti', statusReason: 'Sakit', statusSince: '2026-09-01' })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ nim: '26FBS3099', name: 'Ayu Lestari', phone: '081122223333', status: 'cuti', statusSince: '2026-09-01', statusReason: 'Sakit' })
  const log = firstRow(await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.updated'), eq(auditLogs.entityId, s.profileId))))
  expect([log.before, log.after]).toEqual([
    { nim: '26FBS3012', name: 'Ayu', status: 'in_house', statusSince: '2026-08-01', statusReason: null, phone: '081234567890' },
    { nim: '26FBS3099', name: 'Ayu Lestari', status: 'cuti', statusSince: '2026-09-01', statusReason: 'Sakit', phone: '081122223333' },
  ])
})

test('an imported In house student joins the kelas classes, and the audit row counts them', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const k = await makeCohort({ intakeYear: 2026, label: 'A' })
  const [m1, m2] = [await makeCourse('MK101', 3), await makeCourse('MK102', 2)]
  await makePackage({ semester: 1, courseIds: [m1.id, m2.id] })
  // Classes are made for the programs the kelas holds, so it has a D2 member
  await makeStudent({ cohortId: k.id, nim: '26FBS3020' })
  const cookie = await cookieFor(app)
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: k.id, semester: 1 }] } })).status).toBe(200)
  expect(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, k.id))).toHaveLength(2)
  const header = ['NIM', 'Nama', 'Gender', 'Tahun masuk', 'Angkatan', 'Program', 'Jurusan', 'Status perkuliahan', 'Email', 'No HP', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'NIK', 'Alasan', 'Sejak', 'Asal', 'Mulai magang', 'Kembali dari tempat magang', 'Tempat lahir', 'Tanggal lahir', 'Gelombang masuk']
  const cells: Record<string, string | number> = { NIM: '26FBS3013', Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Angkatan: 26, Program: 'D2', Jurusan: 'FBS', 'Status perkuliahan': 'In house', 'No HP': '081234567890', Kelas: 'FBS2-26A', 'Tempat lahir': 'Denpasar', 'Tanggal lahir': '2005-07-16' }
  const file = await sheetFile([header, header.map((h) => cells[h] ?? '')])
  const res = await upload(app, '/api/students/import', { cookie, file })
  expect(await res.json()).toEqual({ imported: 1, warnings: ['Kasir tidak bisa dihubungi, jadi NIM belum dicek ke kasir'] })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.imported')))
  expect(log.after).toMatchObject({ nim: '26FBS3013', cohortId: k.id, classesJoined: 2 })
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, String(log.entityId)))).toHaveLength(2)
})
