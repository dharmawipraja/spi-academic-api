import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { DRIVE_ID_TEXT, recordAudit } from '../src/modules/audit/service.ts'
import { eq } from 'drizzle-orm'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()

test('only Admin Sistem can read the audit log', async () => {
  const cookie = await loginAs(app, await createUser({ roles: ['pimpinan'] }))
  expect((await call(app, 'GET', '/api/audit-logs', { cookie })).status).toBe(403)
})

test('filters by action and entity, newest first, with the actor name', async () => {
  const admin = await createUser({ name: 'Admin', roles: ['admin_sistem'] })
  const cookie = await loginAs(app, admin)
  await recordAudit({ actorId: admin.id, action: 'user.updated', entityType: 'user', entityId: 'u1' })
  await recordAudit({ actorId: admin.id, action: 'user.updated', entityType: 'user', entityId: 'u2' })
  const page = await (await call(app, 'GET', '/api/audit-logs?action=user.updated&entityId=u2', { cookie })).json()
  expect(page.items).toHaveLength(1)
  expect(page.items[0]).toMatchObject({ entityId: 'u2', actor: { id: admin.id, name: 'Admin' } })
  expect(typeof page.items[0].id).toBe('string')
})

test('lists newest first', async () => {
  const cookie = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  await db.insert(auditLogs).values([
    { action: 'user.created', entityId: 'old', createdAt: new Date('2026-01-01T00:00:00Z') },
    { action: 'user.created', entityId: 'new', createdAt: new Date('2026-02-01T00:00:00Z') },
  ])
  const page = await (await call(app, 'GET', '/api/audit-logs?action=user.created', { cookie })).json()
  expect(page.items.map((i: { entityId: string }) => i.entityId)).toEqual(['new', 'old'])
})

test('a day filter means a WITA day', async () => {
  const cookie = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  await db.insert(auditLogs).values([
    { action: 'user.updated', entityId: 'inside', createdAt: new Date('2026-11-03T16:30:00Z') }, // 00:30 WITA, 4 Nov
    { action: 'user.updated', entityId: 'before', createdAt: new Date('2026-11-03T15:59:00Z') }, // 23:59 WITA, 3 Nov
    { action: 'user.updated', entityId: 'after', createdAt: new Date('2026-11-04T16:00:00Z') }, // 00:00 WITA, 5 Nov
  ])
  const page = await (await call(app, 'GET', '/api/audit-logs?action=user.updated&from=2026-11-04&to=2026-11-04', { cookie })).json()
  expect(page.items.map((i: { entityId: string }) => i.entityId)).toEqual(['inside'])
})

test.each(['from=2026-02-30', 'to=2026-13-01', 'from=4-11-2026', 'from=0000-01-01', 'actorId=nope'])('rejects bad filter %s', async (qs) => {
  const cookie = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const res = await call(app, 'GET', `/api/audit-logs?${qs}`, { cookie })
  expect(res.status).toBe(422)
  expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
})

// Admin Sistem sees every value (owner, 2026-12-24, in place of ruling R16 and SAK-95); only a Drive file id is replaced
test('student rows in the listing show the data diri, the payment amounts and the Cuti or Keluar reason', async () => {
  const admin = await createUser({ roles: ['admin_sistem'] })
  const adminCookie = await loginAs(app, admin)
  const staff = await cookieFor(app)
  const fbs = firstRow(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, 'FBS')))
  const created = await (await call(app, 'POST', '/api/students', { cookie: staff, json: { nim: '26FBS1001', name: 'Ayu', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: fbs.id, nik: '5171014501070001', phone: '081234567890' } })).json()
  await call(app, 'PATCH', `/api/students/${created.id}`, { cookie: staff, json: { status: 'cuti', statusReason: 'Sakit' } })
  expect((await call(app, 'PATCH', `/api/students/${created.id}`, { cookie: staff, json: { address: 'Jl. Kenanga 3', emergencyName: 'Made Sari', emergencyRelation: 'Ibu', emergencyPhone: '081333334444' } })).status).toBe(200)

  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: created.id, before: { totalFee: 20_000_000, paidAmount: 15_500_000, outstandingBalance: 4_500_000 }, after: { totalFee: 18_000_000, paidAmount: 18_000_000, outstandingBalance: 0 }, ip: null })

  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${created.id}`, { cookie: adminCookie })).json()
  expect(page.items).toHaveLength(4)
  const [amounts, address, cuti, added] = page.items
  expect(amounts).toMatchObject({ before: { totalFee: 20_000_000, paidAmount: 15_500_000, outstandingBalance: 4_500_000 }, after: { outstandingBalance: 0 } })
  expect(address.after).toMatchObject({ address: 'Jl. Kenanga 3', emergencyName: 'Made Sari', emergencyRelation: 'Ibu', emergencyPhone: '081333334444' })
  expect(cuti.after).toMatchObject({ status: 'cuti', statusReason: 'Sakit' })
  expect(added.after).toMatchObject({ nim: '26FBS1001', nik: '5171014501070001', phone: '081234567890', birthPlace: 'Denpasar', birthDate: '2005-07-16' })
  expect(page.names).toEqual({ [created.id]: 'Ayu (26FBS1001)' })
})

test('a download row in the listing shows its whole filter', async () => {
  const staff = await cookieFor(app)
  const fbs = firstRow(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, 'FBS')))
  await call(app, 'POST', '/api/students', { cookie: staff, json: { nim: '26FBS1001', name: 'Ayu', gender: 'p', intakeYear: 2026, level: 'd1', jurusanId: fbs.id } })
  expect((await call(app, 'GET', '/api/students/export?payment=belum&wisuda=terdaftar&search=26FBS1001', { cookie: staff })).status).toBe(200)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const page = await (await call(app, 'GET', '/api/audit-logs?action=student.exported', { cookie: admin })).json()
  expect(page.items).toHaveLength(1)
  expect(page.items[0].after).toEqual({ count: 0, filter: { search: '26FBS1001', payment: ['belum'], wisuda: ['terdaftar'] } })
})

test('wisuda rows in the listing show the reasons and the fee tick, and a laporan its file name but not the Drive id', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  const roundId = crypto.randomUUID()
  const wisuda = { actorId: null, entityType: 'wisuda_record', entityId: id, ip: null }
  await recordAudit({ actorId: null, action: 'magang.laporan_uploaded', entityType: 'student', entityId: id, before: { status: 'training' }, after: { laporanDriveId: 'drive-1', laporanName: '24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', laporanReceivedOn: '2026-11-18', outcome: 'belum_lunas' }, ip: null })
  await recordAudit({ ...wisuda, action: 'graduation.tandai_bayar', before: { roundId, feePaidAt: null }, after: { roundId, feePaidAt: '2026-11-18T02:00:00.000Z' } })
  await recordAudit({ ...wisuda, action: 'graduation.tidak_ikut', before: { roundId, tidakIkutReason: null }, after: { roundId, tidakIkutReason: 'Hamil' } })
  await recordAudit({ ...wisuda, action: 'graduation.batal', before: { roundId, batalReason: null, batalAt: null }, after: { roundId: null, batalReason: 'Pindah', batalAt: '2026-11-18T03:00:00.000Z' } })
  await recordAudit({ actorId: null, action: 'magang.laporan_undone', entityType: 'student', entityId: id, before: { status: 'lulus', laporanDriveId: 'drive-1', laporanName: 'x.pdf' }, after: { status: 'training' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  // Newest first
  expect(page.items.map((i: { before: unknown; after: unknown }) => [i.before, i.after])).toEqual([
    [{ status: 'lulus', laporanDriveId: DRIVE_ID_TEXT, laporanName: 'x.pdf' }, { status: 'training' }],
    [{ roundId, batalReason: null, batalAt: null }, { roundId: null, batalReason: 'Pindah', batalAt: '2026-11-18T03:00:00.000Z' }],
    [{ roundId, tidakIkutReason: null }, { roundId, tidakIkutReason: 'Hamil' }],
    [{ roundId, feePaidAt: null }, { roundId, feePaidAt: '2026-11-18T02:00:00.000Z' }],
    [{ status: 'training' }, { laporanDriveId: DRIVE_ID_TEXT, laporanName: '24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', laporanReceivedOn: '2026-11-18', outcome: 'belum_lunas' }],
  ])
  // The stored row keeps the id
  const stored = await db.select().from(auditLogs).where(eq(auditLogs.entityId, id))
  expect(stored.find((l) => l.action === 'magang.laporan_uploaded')!.after).toMatchObject({ laporanDriveId: 'drive-1' })
})

test('a tugas akhir row shows its file name but not the Drive id, and a room row shows its change', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'tugas_akhir.uploaded', entityType: 'student', entityId: id, before: { driveId: 'drive-1', name: 'lama.pdf' }, after: { driveId: 'drive-2', name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', receivedOn: '2027-06-01', outcome: 'ganti_file' }, ip: null })
  await recordAudit({ actorId: null, action: 'tugas_akhir.undone', entityType: 'student', entityId: id, before: { driveId: 'drive-2', name: 'x.pdf', receivedOn: '2027-06-01' }, after: { driveId: null }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { before: unknown; after: unknown }) => [i.before, i.after])).toEqual([
    // A cleared id stays null: there is nothing to hide
    [{ driveId: DRIVE_ID_TEXT, name: 'x.pdf', receivedOn: '2027-06-01' }, { driveId: null }],
    [{ driveId: DRIVE_ID_TEXT, name: 'lama.pdf' }, { driveId: DRIVE_ID_TEXT, name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', receivedOn: '2027-06-01', outcome: 'ganti_file' }],
  ])
  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: id, before: { name: 'Ayu' }, after: { name: 'Ayu Lestari' }, ip: null })
  const renamed = (await (await call(app, 'GET', `/api/audit-logs?entityId=${id}&action=student.updated`, { cookie: admin })).json()).items[0]
  expect([renamed.before, renamed.after]).toEqual([{ name: 'Ayu' }, { name: 'Ayu Lestari' }])
  const room = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'room.updated', entityType: 'room', entityId: room, before: { name: 'R1' }, after: { name: 'R2' }, ip: null })
  expect((await (await call(app, 'GET', `/api/audit-logs?entityId=${room}`, { cookie: admin })).json()).items[0].after).toEqual({ name: 'R2' })
})

test('a Wisuda download row shows its filter', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'graduation.exported', entityType: 'graduation_round', entityId: id, after: { count: 1, filter: { word: 'belum_bayar', search: '24FBS1001' } }, ip: null })
  await recordAudit({ actorId: null, action: 'graduation.round_updated', entityType: 'graduation_round', entityId: id, before: { name: 'G1' }, after: { name: 'G2' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { after: unknown }) => i.after)).toEqual([{ name: 'G2' }, { count: 1, filter: { word: 'belum_bayar', search: '24FBS1001' } }])
})

test('a Koreksi kehadiran row shows its reason, the Tidak ikut reason and the automatic mark', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  const roundId = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'graduation.attendance_fixed', entityType: 'wisuda_record', entityId: id,
    before: { roundId, outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: true }, after: { roundId, outcome: 'hadir', tidakIkutReason: null, tidakIkutAuto: false, reason: 'Kasir terlambat' }, ip: null })
  const [item] = (await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()).items
  expect([item.before, item.after]).toEqual([{ roundId, outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: true }, { roundId, outcome: 'hadir', tidakIkutReason: null, tidakIkutAuto: false, reason: 'Kasir terlambat' }])
})

test('a row of any entity type shows its before and after, with a Drive id replaced at any depth', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'user.updated', entityType: 'something_new', entityId: id, before: { x: 'a' }, after: { files: [{ driveId: 'drive-9', name: 'a.pdf' }] }, ip: null })
  await recordAudit({ actorId: null, action: 'user.updated', entityType: 'user', entityId: id, before: { name: 'Ayu' }, after: { name: 'Ayu Lestari' }, ip: null })
  await recordAudit({ actorId: null, action: 'partner.updated', entityType: 'partner', entityId: id, before: { name: 'Hotel A' }, after: { name: 'Hotel B' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { entityType: string; before: unknown; after: unknown }) => [i.entityType, i.before, i.after])).toEqual([
    ['partner', { name: 'Hotel A' }, { name: 'Hotel B' }],
    ['user', { name: 'Ayu' }, { name: 'Ayu Lestari' }],
    ['something_new', { x: 'a' }, { files: [{ driveId: DRIVE_ID_TEXT, name: 'a.pdf' }] }],
  ])
})

test('nilai rows show the scores, and the page names the mahasiswa, kelas kuliah and pertemuan behind their ids', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const ayu = await makeStudent({ cohortId: kelas.id, nim: '26FBS1001', name: 'Ayu' })
  const { id: enrollmentId } = firstRow(await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: 'generated' }).returning())
  const m = firstRow(await db.insert(classMeetings).values({ offeringId: o.id, originalDate: '2026-10-05', originalStartsAt: '08:00', date: '2026-10-05', startsAt: '08:00', endsAt: '10:00' }).returning())
  const move = [{ fromEnrollmentId: crypto.randomUUID(), toEnrollmentId: enrollmentId, before: { ujian: null }, after: { ujian: 70 } }]
  const nilai = { rows: [{ enrollmentId, before: { ujian: null }, after: { ujian: 70 } }] }
  const absensi = { students: [{ studentProfileId: ayu.profileId, before: null, after: 'hadir' }] }
  await recordAudit({ actorId: null, action: 'enrollment.nilai_saved', entityType: 'class_offering', entityId: o.id, after: nilai })
  await recordAudit({ actorId: null, action: 'class_offering.restored', entityType: 'class_offering', entityId: o.id, after: { studentsBack: 1, scoresMoved: move } })
  await recordAudit({ actorId: null, action: 'class_meeting.attendance_saved', entityType: 'class_meeting', entityId: m.id, after: absensi })
  await recordAudit({ actorId: null, action: 'magang.nilai_saved', entityType: 'student', entityId: ayu.profileId, before: { exam: 'ujian_laporan', role: 'penguji_1', pendahuluan: null }, after: { exam: 'ujian_laporan', role: 'penguji_1', pendahuluan: 80 } })
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const page = await (await call(app, 'GET', '/api/audit-logs?pageSize=50', { cookie: admin })).json()
  const of = (action: string) => page.items.find((i: { action: string }) => i.action === action)
  expect(of('enrollment.nilai_saved').after).toEqual(nilai)
  expect(of('class_offering.restored').after).toEqual({ studentsBack: 1, scoresMoved: move })
  expect(of('class_meeting.attendance_saved').after).toEqual(absensi)
  expect(of('magang.nilai_saved')).toMatchObject({ before: { pendahuluan: null }, after: { pendahuluan: 80 } })
  // The row the scores came from is gone, so it has no name
  const course = firstRow(await db.select({ name: courses.name }).from(courses).where(eq(courses.id, mk.id)))
  const label = firstRow(await db.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, kelas.id))).label
  const title = `MK101 ${course.name} · ${label}`
  expect(page.names).toEqual({ [enrollmentId]: 'Ayu (26FBS1001)', [ayu.profileId]: 'Ayu (26FBS1001)', [o.id]: title, [m.id]: `${title} · 5 Okt 2026` })
})
