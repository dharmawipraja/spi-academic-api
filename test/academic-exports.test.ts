import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, createUser, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm, readXlsx, runsToday, upload } from './helpers.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// Excel downloads of the Kelas kuliah list, one kelas kuliah's absensi and nilai, and the kurikulum (Staf Akademik only)

const app = createApp()

// As attendance.test.ts: Saturday 2026-11-21 WITA, so the ganjil 2026 Monday 2026-10-05 is a held meeting
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterAll(() => {
  vi.useRealTimers()
})

async function setup() {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const mk = await makeCourse('MK101', 3)
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const [cancelled] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK102', 2)).id, semester: 1, cancelledAt: new Date() }).returning()
  const sari = await makeDosen({ name: 'Bu Sari' })
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
  return { staf, term, kelas, mk, o, cancelled, sari }
}

test('the Kelas kuliah list downloads every class of the semester, cancelled ones marked', async () => {
  const { staf, term, o, mk, kelas } = await setup()
  const ayu = await makeStudent({ cohortId: kelas.id, nim: '26FBS1001', name: 'Ayu' })
  await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: 'generated' })
  const res = await call(app, 'GET', `/api/class-offerings/export?termId=${term.id}`, { cookie: staf })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="kelas-kuliah-Ganjil-2026-2027.xlsx"')
  const rows = await readXlsx(res)
  expect(rows[0]).toEqual(['Kelas', 'Kode', 'Mata Kuliah', 'SKS', 'Semester', 'Dosen', 'Jadwal', 'Mahasiswa', 'Nilai lengkap', 'Keterangan'])
  expect(rows.slice(1)).toEqual([
    ['FBS26A', 'MK101', 'Mata Kuliah MK101', '3', '1', 'Bu Sari', 'Senin 08:00-10:00', '1', '0/1', ''],
    ['FBS26A', 'MK102', 'Mata Kuliah MK102', '2', '1', '', '', '0', '0/0', 'Dibatalkan'],
  ])
  // The same order as the list: sorted by Mata Kuliah, descending
  const sorted = await readXlsx(await call(app, 'GET', `/api/class-offerings/export?termId=${term.id}&sort=course&dir=desc`, { cookie: staf }))
  expect(sorted.slice(1).map((r) => r[1])).toEqual(['MK102', 'MK101'])
})

test('one kelas kuliah downloads its absensi rekap and nilai, one row per student, and the download is audited', async () => {
  const { staf, term, o, mk, kelas } = await setup()
  const enrol = async (name: string, nim: string, left = false) => {
    const s = await makeStudent({ cohortId: kelas.id, nim, name })
    const e = firstRow(await db.insert(enrollments).values({
      studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: 'generated',
      ...(left ? { leftAt: new Date('2026-11-01T09:00:00+08:00'), leftReason: 'status' as const } : {}),
    }).returning())
    return { ...s, enrollmentId: e.id }
  }
  const ayu = await enrol('Ayu', '26FBS1001')
  const budi = await enrol('Budi', '26FBS1002', true)
  const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, '2026-10-05'))))
  expect((await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie: staf, json: { materi: 'Pengantar', metode: 'Ceramah', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'alpa' }] } })).status).toBe(200)
  const all80 = { kehadiran: 80, tugas: 80, sikap: 80, praktik: 80, ujian: 80 }
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/nilai`, { cookie: staf, json: { rows: [{ enrollmentId: ayu.enrollmentId, scores: all80 }, { enrollmentId: budi.enrollmentId, scores: { tugas: 70 } }] } })).status).toBe(200)

  const res = await call(app, 'GET', `/api/class-offerings/${o.id}/export`, { cookie: staf })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="kelas-kuliah-MK101-FBS26A.xlsx"')
  const rows = await readXlsx(res)
  expect(rows[0]).toEqual(['NIM', 'Nama', 'Keterangan', 'Hadir', 'Izin', 'Sakit', 'Alpa', 'Belum diisi', 'Kehadiran (20%)', 'Tugas (10%)', 'Sikap (10%)', 'UAS (25%)', 'Praktik (35%)', 'Nilai Akhir'])
  // Belum diisi (column 8) is the rekap's own count of held meetings left empty, tested in attendance.test.ts
  const ayuRow = defined(rows[1], 'Ayu\'s row')
  const budiRow = defined(rows[2], 'Budi\'s row')
  expect([...ayuRow.slice(0, 7), ...ayuRow.slice(8)]).toEqual(['26FBS1001', 'Ayu', '', '1', '0', '0', '0', '80', '80', '80', '80', '80', '80'])
  expect([...budiRow.slice(0, 7), ...budiRow.slice(8)]).toEqual(['26FBS1002', 'Budi', 'Berhenti ikut', '0', '0', '0', '1', '', '70', '', '', '', ''])
  expect(Number(ayuRow[7])).toBeGreaterThan(0)

  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.exported')))
  expect([log.entityType, log.entityId, log.after]).toEqual(['class_offering', o.id, { count: 2 }])
})

test('a class\'s students are in NIM order on every page and in every file, whatever their names', async () => {
  const { staf, term, o, mk, kelas } = await setup()
  // Names in the opposite order to the NIMs; Budi's class row goes, so only the absensi still lists them
  const students = [['Citra', '26FBS1001'], ['Budi', '26FBS1002'], ['Ayu', '26FBS1003']] as const
  const ids: string[] = []
  for (const [name, nim] of [...students].reverse()) {
    const s = await makeStudent({ cohortId: kelas.id, nim, name })
    await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: 'generated' })
    ids.push(s.profileId)
  }
  const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, '2026-10-05'))))
  expect((await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie: staf, json: { materi: 'Pengantar', metode: 'Ceramah', statuses: ids.map((studentProfileId) => ({ studentProfileId, status: 'hadir' })) } })).status).toBe(200)
  await db.delete(enrollments).where(eq(enrollments.studentProfileId, defined(ids[1], 'Budi')))

  const nims = (rows: { nim: string }[]) => rows.map((r) => r.nim)
  const json = async (path: string) => (await call(app, 'GET', path, { cookie: staf })).json()
  const sheet = async (path: string) => (await readXlsx(await call(app, 'GET', path, { cookie: staf }))).slice(1).map((r) => r[0])
  const kelasRekap = `/api/cohorts/${kelas.id}/attendance-summary`
  const all = students.map(([, nim]) => nim)
  const onSheet = ['26FBS1001', '26FBS1003']
  expect({
    absensi: nims((await json(`/api/class-meetings/${m.id}/attendance`)).students),
    rekap: nims((await json(`/api/class-offerings/${o.id}/attendance-summary`)).items),
    rekapKelas: nims((await json(`${kelasRekap}?termId=${term.id}`)).rows),
    nilai: nims((await json(`/api/class-offerings/${o.id}/nilai`)).rows),
    classFile: await sheet(`/api/class-offerings/${o.id}/export`),
    rekapKelasFile: await sheet(`${kelasRekap}/export?termId=${term.id}`),
    nilaiTemplate: await sheet(`/api/class-offerings/${o.id}/nilai/template`),
  }).toEqual({ absensi: all, rekap: all, rekapKelas: all, nilai: onSheet, classFile: all, rekapKelasFile: all, nilaiTemplate: onSheet })
})

test('a student whose row now counts for their later program is not marked as gone in the download', async () => {
  const { staf, term, o, mk, kelas } = await setup()
  await runsToday(term.id) // the later program begins by the database's clock, which isn't held
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS1001', name: 'Ayu', level: 'd1' })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: 'generated' })
  const lanjut = await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: staf, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, cohortId: kelas.id } })
  expect(lanjut.status).toBe(201)
  const rows = await readXlsx(await call(app, 'GET', `/api/class-offerings/${o.id}/export`, { cookie: staf }))
  expect(rows.slice(1).map((r) => r.slice(0, 3))).toEqual([['26FBS1001', 'Ayu', '']])
})

test('only Staf Akademik downloads the Kelas kuliah files, not Pimpinan or the class\'s own dosen', async () => {
  const { term, o, sari } = await setup()
  const dosen = await loginAs(app, sari)
  for (const cookie of [await cookieFor(app, 'pimpinan'), await cookieFor(app, 'admin_sistem'), dosen]) {
    expect((await call(app, 'GET', `/api/class-offerings/export?termId=${term.id}`, { cookie })).status).toBe(403)
    expect((await call(app, 'GET', `/api/class-offerings/${o.id}/export`, { cookie })).status).toBe(403)
  }
  expect((await call(app, 'GET', `/api/class-offerings/${crypto.randomUUID()}/export`, { cookie: await cookieFor(app) })).status).toBe(404)
  expect((await call(app, 'GET', `/api/class-offerings/export?termId=${crypto.randomUUID()}`, { cookie: await cookieFor(app) })).status).toBe(404)
})

test('the kurikulum downloads one row per mata kuliah, in the import\'s columns plus name and SKS, filtered like the board', async () => {
  const staf = await cookieFor(app)
  const a = await makeCourse('MK201', 2)
  const b = await makeCourse('MK101', 3)
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [a.id, b.id] })
  await makePackage({ jurusan: 'FBS', level: 'd2', semester: 2, courseIds: [a.id] })
  const res = await call(app, 'GET', '/api/curriculum-packages/export', { cookie: staf })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="kurikulum.xlsx"')
  const rows = await readXlsx(res)
  expect(rows).toEqual([
    ['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah', 'Nama Mata Kuliah', 'SKS'],
    ['FBS', 'D1', '1', 'MK101', 'Mata Kuliah MK101', '3'],
    ['FBS', 'D1', '1', 'MK201', 'Mata Kuliah MK201', '2'],
    ['FBS', 'D2', '2', 'MK201', 'Mata Kuliah MK201', '2'],
  ])
  // As the board shows one jurusan and program, named after them
  const board = await call(app, 'GET', `/api/curriculum-packages/export?jurusanId=${await jurusanId('FBS')}&level=d2`, { cookie: staf })
  expect(board.headers.get('content-disposition')).toBe('attachment; filename="kurikulum-FBS-D2.xlsx"')
  expect((await readXlsx(board)).slice(1)).toEqual([['FBS', 'D2', '2', 'MK201', 'Mata Kuliah MK201', '2']])
  // The file goes back in through Impor kurikulum (another copy, or after a reset): the extra columns are ignored
  const bytes = await (await call(app, 'GET', '/api/curriculum-packages/export', { cookie: staf })).arrayBuffer()
  await db.delete(curriculumPackageCourses)
  await db.delete(curriculumPackages)
  const back = await upload(app, '/api/curriculum-packages/import', { cookie: staf, file: new File([bytes], 'kurikulum.xlsx') })
  expect([back.status, (await back.json()).imported]).toEqual([200, 3])
  for (const role of ['pimpinan', 'admin_sistem', 'dosen'] as const) {
    expect((await call(app, 'GET', '/api/curriculum-packages/export', { cookie: await cookieFor(app, role) })).status).toBe(403)
  }
  expect((await call(app, 'GET', '/api/curriculum-packages/export', { cookie: await loginAs(app, await createUser({ roles: ['mahasiswa'] })) })).status).toBe(403)
})
