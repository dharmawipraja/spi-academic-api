import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { eq } from 'drizzle-orm'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { call, cookieFor, createUser, loginAs } from './helpers.ts'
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

test('student rows in the listing leave out any payment amount, the NIK, the phone and the Cuti or Keluar reason', async () => {
  const admin = await createUser({ roles: ['admin_sistem'] })
  const adminCookie = await loginAs(app, admin)
  const staff = await cookieFor(app)
  const fbs = firstRow(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, 'FBS')))
  const created = await (await call(app, 'POST', '/api/students', { cookie: staff, json: { nim: '26FBS1001', name: 'Ayu', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: fbs.id, nik: '5171014501070001', phone: '081234567890' } })).json()
  await call(app, 'PATCH', `/api/students/${created.id}`, { cookie: staff, json: { status: 'cuti', statusReason: 'Sakit' } })
  expect((await call(app, 'PATCH', `/api/students/${created.id}`, { cookie: staff, json: { address: 'Jl. Kenanga 3', emergencyName: 'Made Sari', emergencyRelation: 'Ibu', emergencyPhone: '081333334444' } })).status).toBe(200)

  // No step writes amounts today; a row that carried them (any writer, now or later) is hidden all the same
  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: created.id, before: { totalFee: 20_000_000, paidAmount: 15_500_000, outstandingBalance: 4_500_000 }, after: { totalFee: 18_000_000, paidAmount: 18_000_000, outstandingBalance: 0 }, ip: null })

  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${created.id}`, { cookie: adminCookie })).json()
  expect(page.items).toHaveLength(4)
  for (const i of page.items) {
    for (const key of ['totalFee', 'paidAmount', 'outstandingBalance', 'nik', 'phone', 'birthPlace', 'birthDate', 'statusReason', 'address', 'emergencyName', 'emergencyRelation', 'emergencyPhone']) {
      expect(i.before ?? {}).not.toHaveProperty(key)
      expect(i.after).not.toHaveProperty(key)
    }
  }
  expect(page.items.find((i: { action: string }) => i.action === 'student.created').after).toMatchObject({ nim: '26FBS1001' })
  const stored = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.created')))
  expect(stored.after).toMatchObject({ nik: '5171014501070001', phone: '081234567890', birthPlace: 'Denpasar', birthDate: '2005-07-16' })
  // What stays visible is enough to follow the change
  expect(page.items.filter((i: { action: string }) => i.action === 'student.updated').map((i: { after: unknown }) => i.after)).toContainEqual(expect.objectContaining({ status: 'cuti' }))
})

test('a download row in the listing leaves out the payment and wisuda filters, which next to a NIM would tell who still owes', async () => {
  const staff = await cookieFor(app)
  const fbs = firstRow(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, 'FBS')))
  await call(app, 'POST', '/api/students', { cookie: staff, json: { nim: '26FBS1001', name: 'Ayu', gender: 'p', intakeYear: 2026, level: 'd1', jurusanId: fbs.id } })
  // Terdaftar means the wisuda fee is paid, so that filter says as much about payment as the other
  expect((await call(app, 'GET', '/api/students/export?payment=belum&wisuda=terdaftar&search=26FBS1001', { cookie: staff })).status).toBe(200)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const page = await (await call(app, 'GET', '/api/audit-logs?action=student.exported', { cookie: admin })).json()
  expect(page.items).toHaveLength(1)
  expect(page.items[0].after).toEqual({ count: 0, filter: { search: '26FBS1001' } })
  const stored = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.exported')))
  expect(stored.after).toEqual({ count: 0, filter: { search: '26FBS1001', payment: ['belum'], wisuda: ['terdaftar'] } })
})

test('wisuda rows in the listing leave out the reasons, the fee tick and the laporan file', async () => {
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
  // Newest first. What is left says what changed without the private part
  expect(page.items.map((i: { before: unknown; after: unknown }) => [i.before, i.after])).toEqual([
    [{ status: 'lulus' }, { status: 'training' }],
    [{ roundId, batalAt: null }, { roundId: null, batalAt: '2026-11-18T03:00:00.000Z' }],
    [{ roundId }, { roundId }],
    [{ roundId }, { roundId }],
    [{ status: 'training' }, { laporanReceivedOn: '2026-11-18', outcome: 'belum_lunas' }],
  ])
  const stored = await db.select().from(auditLogs).where(eq(auditLogs.entityId, id))
  expect(stored.find((l) => l.action === 'graduation.tidak_ikut')!.after).toMatchObject({ tidakIkutReason: 'Hamil' })
})

test('a tugas akhir row leaves out the Drive file, and a room row shows its change', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'tugas_akhir.uploaded', entityType: 'student', entityId: id, before: { driveId: 'drive-1', name: 'lama.pdf' }, after: { driveId: 'drive-2', name: '24FBS1001 - Ayu - D3 FBS - Tugas akhir.pdf', receivedOn: '2027-06-01', outcome: 'ganti_file' }, ip: null })
  await recordAudit({ actorId: null, action: 'tugas_akhir.undone', entityType: 'student', entityId: id, before: { driveId: 'drive-2', name: 'x.pdf', receivedOn: '2027-06-01' }, after: { driveId: null }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { before: unknown; after: unknown }) => [i.before, i.after])).toEqual([
    [{ receivedOn: '2027-06-01' }, {}],
    [{}, { receivedOn: '2027-06-01', outcome: 'ganti_file' }],
  ])
  // Other student rows keep the name: a rename shows
  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: id, before: { name: 'Ayu' }, after: { name: 'Ayu Lestari' }, ip: null })
  const renamed = (await (await call(app, 'GET', `/api/audit-logs?entityId=${id}&action=student.updated`, { cookie: admin })).json()).items[0]
  expect([renamed.before, renamed.after]).toEqual([{ name: 'Ayu' }, { name: 'Ayu Lestari' }])
  const room = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'room.updated', entityType: 'room', entityId: room, before: { name: 'R1' }, after: { name: 'R2' }, ip: null })
  expect((await (await call(app, 'GET', `/api/audit-logs?entityId=${room}`, { cookie: admin })).json()).items[0].after).toEqual({ name: 'R2' })
})

test('a Wisuda download row leaves out its word filter and search, which together would tell who has not paid', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'graduation.exported', entityType: 'graduation_round', entityId: id, after: { count: 1, filter: { word: 'belum_bayar', search: '24FBS1001' } }, ip: null })
  await recordAudit({ actorId: null, action: 'graduation.round_updated', entityType: 'graduation_round', entityId: id, before: { name: 'G1' }, after: { name: 'G2' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { after: unknown }) => i.after)).toEqual([{ name: 'G2' }, { count: 1, filter: {} }])
})

test('a Koreksi kehadiran row leaves out its reason, the Tidak ikut reason and the automatic mark', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  const roundId = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'graduation.attendance_fixed', entityType: 'wisuda_record', entityId: id,
    before: { roundId, outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: true }, after: { roundId, outcome: 'hadir', tidakIkutReason: null, tidakIkutAuto: false, reason: 'Kasir terlambat' }, ip: null })
  const [item] = (await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()).items
  expect([item.before, item.after]).toEqual([{ roundId, outcome: 'tidak_ikut' }, { roundId, outcome: 'hadir' }])
})

test('a row of an entity type the listing does not know shows no before or after; the known ones keep theirs (ruling R16)', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'user.updated', entityType: 'something_new', entityId: id, before: { secret: 'a' }, after: { secret: 'b' }, ip: null })
  await recordAudit({ actorId: null, action: 'user.updated', entityType: 'user', entityId: id, before: { name: 'Ayu' }, after: { name: 'Ayu Lestari' }, ip: null })
  await recordAudit({ actorId: null, action: 'partner.updated', entityType: 'partner', entityId: id, before: { name: 'Hotel A' }, after: { name: 'Hotel B' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { entityType: string; before: unknown; after: unknown }) => [i.entityType, i.before, i.after])).toEqual([
    ['partner', { name: 'Hotel A' }, { name: 'Hotel B' }],
    ['user', { name: 'Ayu' }, { name: 'Ayu Lestari' }],
    ['something_new', null, null],
  ])
})

// The policy (ruling R16): payment facts are hidden wherever hiding works (amounts, the wisuda fee tick, the download
// filters that tell who owes today). Whether biaya kuliah was lunas at a step can't be hidden, because every Lulus means it
// was and the order of the rows shows it, so the rows of that step show it as they are rather than pretend.
test('the rows that tell whether biaya kuliah was lunas show it as it is, consistently', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const id = crypto.randomUUID()
  const roundId = crypto.randomUUID()
  await recordAudit({ actorId: null, action: 'magang.returned', entityType: 'student', entityId: id, before: { status: 'training', statusSince: '2026-09-01' }, after: { status: 'lulus', statusSince: '2026-11-18', magang: 'kembali' }, ip: null })
  await recordAudit({ actorId: null, action: 'student.lulus', entityType: 'student', entityId: id, before: { status: 'training', statusSince: '2026-09-01' }, after: { status: 'lulus', statusSince: '2026-11-18', roundId, via: 'unggah' }, ip: null })
  await recordAudit({ actorId: null, action: 'magang.laporan_uploaded', entityType: 'student', entityId: id, before: { status: 'training' }, after: { laporanDriveId: 'drive-1', laporanName: 'x.pdf', laporanReceivedOn: '2026-11-18', outcome: 'lulus_gelombang' }, ip: null })
  await recordAudit({ actorId: null, action: 'graduation.attendance_fixed', entityType: 'wisuda_record', entityId: id,
    before: { roundId, outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas' }, after: { roundId, outcome: 'hadir', tidakIkutReason: null, reason: 'Kasir terlambat' }, ip: null })
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${id}`, { cookie: admin })).json()
  expect(page.items.map((i: { action: string; before: unknown; after: unknown }) => [i.action, i.before, i.after])).toEqual([
    ['graduation.attendance_fixed', { roundId, outcome: 'tidak_ikut' }, { roundId, outcome: 'hadir' }],
    ['magang.laporan_uploaded', { status: 'training' }, { laporanReceivedOn: '2026-11-18', outcome: 'lulus_gelombang' }],
    ['student.lulus', { status: 'training', statusSince: '2026-09-01' }, { status: 'lulus', statusSince: '2026-11-18', roundId, via: 'unggah' }],
    ['magang.returned', { status: 'training', statusSince: '2026-09-01' }, { status: 'lulus', statusSince: '2026-11-18', magang: 'kembali' }],
  ])
})

// SAK-95: a nilai is student data, so Admin Sistem's listing leaves out every score: the magang and tugas akhir aspects,
// a nilai sebelum sistem, the kelas kuliah sheet's rows, scores that followed a kelas move, and a download's nilai filter
test('nilai rows in the listing leave out the scores and a download leaves out its nilai filter', async () => {
  const s = '00000000-0000-4000-8000-000000000001'
  const o = '00000000-0000-4000-8000-000000000002'
  const move = [{ fromEnrollmentId: 'a', toEnrollmentId: 'b', before: { ujian: null }, after: { ujian: 70 } }]
  const rows: Parameters<typeof recordAudit>[0][] = [
    { actorId: null, action: 'magang.nilai_saved', entityType: 'student', entityId: s, before: { exam: 'ujian_laporan', role: 'penguji_1', pendahuluan: null }, after: { exam: 'ujian_laporan', role: 'penguji_1', magangId: 'm', dosenId: 'd', pendahuluan: 80, teori: 70, pembahasan: 75, presentasi: 90, materi: 85 } },
    { actorId: null, action: 'tugas_akhir.nilai_saved', entityType: 'student', entityId: s, before: { exam: 'tugas_akhir', role: 'pembimbing' }, after: { exam: 'tugas_akhir', role: 'pembimbing', format: 80, bimbingan: 70, ketepatan: 60 } },
    { actorId: null, action: 'student.prior_grades_imported', entityType: 'student', entityId: s, before: {}, after: { code: 'MK101', semester: 1, sks: 2, score: 85 } },
    { actorId: null, action: 'student.classes_followed', entityType: 'student', entityId: s, after: { from: null, to: 'k', classesLeft: 1, classesJoined: 1, scoresMoved: move } },
    { actorId: null, action: 'enrollment.nilai_saved', entityType: 'class_offering', entityId: o, after: { rows: [{ enrollmentId: 'e', before: { ujian: null }, after: { ujian: 70 } }] } },
    { actorId: null, action: 'class_offering.restored', entityType: 'class_offering', entityId: o, after: { studentsBack: 1, scoresMoved: move } },
    { actorId: null, action: 'student.exported', entityType: 'student', after: { count: 1, filter: { search: 'Ayu', nilai: ['gagal'] } } },
    { actorId: null, action: 'student.document_downloaded', entityType: 'student', entityId: s, after: { document: 'transkrip', format: 'pdf' } },
  ]
  for (const r of rows) await recordAudit(r)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const page = await (await call(app, 'GET', '/api/audit-logs?pageSize=50', { cookie: admin })).json()
  const of = (action: string) => page.items.find((i: { action: string }) => i.action === action)
  expect(of('magang.nilai_saved')).toMatchObject({ before: { exam: 'ujian_laporan', role: 'penguji_1' }, after: { exam: 'ujian_laporan', role: 'penguji_1', magangId: 'm', dosenId: 'd' } })
  expect(Object.keys(of('magang.nilai_saved').after).sort()).toEqual(['dosenId', 'exam', 'magangId', 'role'])
  expect(of('tugas_akhir.nilai_saved').after).toEqual({ exam: 'tugas_akhir', role: 'pembimbing' })
  expect(of('student.prior_grades_imported').after).toEqual({ code: 'MK101', semester: 1, sks: 2 })
  expect(of('student.classes_followed').after).toEqual({ from: null, to: 'k', classesLeft: 1, classesJoined: 1 })
  expect(of('enrollment.nilai_saved').after).toEqual({})
  expect(of('class_offering.restored').after).toEqual({ studentsBack: 1 })
  expect(of('student.exported').after).toEqual({ count: 1, filter: { search: 'Ayu' } })
  // A document's file type is no nilai
  expect(of('student.document_downloaded').after).toEqual({ document: 'transkrip', format: 'pdf' })
})
