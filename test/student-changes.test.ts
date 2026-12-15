import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { call, cookieFor, createUser, jurusanId, kelasFor, lanjutBody, loginAs, makeCohort, makePartner, makeStudent, sheetFile, upload } from './helpers.ts'
import { makeCandidate } from './graduation-helpers.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

const staff = async (name: string) => loginAs(app, await createUser({ name, roles: ['staf_akademik'] }))
const changes = async (id: string, query = '', cookie?: string) =>
  call(app, 'GET', `/api/students/${id}/changes${query}`, { cookie: cookie ?? (await cookieFor(app)) })

test('edits by two staff come back newest first, with who, the program and the fields as before and after', async () => {
  const rina = await staff('Rina')
  const andi = await staff('Andi')
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2026, label: 'A' })
  const kelasB = await makeCohort({ level: 'd1', intakeYear: 2026, label: 'B' })
  const s = await makeStudent({ nim: '26FBS1001', name: 'Ayu', jurusan: 'FBS', level: 'd1', cohortId: kelasA.id })
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: rina, json: { phone: '081111111111' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: andi, json: { cohortId: kelasB.id, name: 'Ayu Lestari' } })).status).toBe(200)

  const res = await changes(s.profileId)
  expect(res.status).toBe(200)
  const page = await res.json()
  expect(page).toMatchObject({ page: 1, pageSize: 20, total: 2 })
  expect(page.items.map((i: { action: string; by: string; level: string }) => [i.action, i.by, i.level])).toEqual([['student.updated', 'Andi', 'd1'], ['student.updated', 'Rina', 'd1']])
  // A kelas is named, not given as its id
  expect(page.items[0].changes).toEqual(expect.arrayContaining([
    { field: 'cohortId', from: 'FBS1-26A', to: 'FBS1-26B' },
    { field: 'name', from: 'Ayu', to: 'Ayu Lestari' },
  ]))
  expect(page.items[1].changes).toEqual([{ field: 'phone', from: '081234567890', to: '081111111111' }])
  // The box asks for the last 3
  const box = await (await changes(s.profileId, '?pageSize=1')).json()
  expect([box.items.length, box.total, box.items[0].by]).toEqual([1, 2, 'Andi'])
})

test('created by: the staff who added the student with the form, or who imported them', async () => {
  const rina = await staff('Rina')
  const json = { nim: '26FBS1002', name: 'Budi', gender: 'l', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890' }
  const made = await call(app, 'POST', '/api/students', { cookie: rina, json: { ...json, cohortId: await kelasFor(json as Parameters<typeof kelasFor>[0]) } })
  expect(made.status).toBe(201)
  const formed = await (await changes((await made.json()).id)).json()
  expect(formed.created).toMatchObject({ by: 'Rina' })
  expect(formed.items.map((i: { action: string }) => i.action)).toEqual(['student.created'])

  // The import writes one row per student, so each one knows who brought it in
  const andi = await staff('Andi')
  const header = ['NIM', 'Nama', 'Gender', 'Tempat lahir', 'Tanggal lahir', 'Tahun masuk', 'Angkatan', 'Program', 'Jurusan', 'Status perkuliahan', 'No HP', 'NIK', 'Asal', 'Alasan', 'Sejak', 'Email', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Kembali dari tempat magang']
  const row = (nim: string, name: string) => [nim, name, 'P', 'Denpasar', '2005-07-16', 2026, 26, 'D1', 'FBS', 'In house', '081234567890', ...header.slice(11).map(() => '')]
  const file = await sheetFile([header, row('26FBS1003', 'Citra'), row('26FBS1004', 'Dewi')])
  const imported = await upload(app, '/api/students/import', { cookie: andi, file })
  expect(imported.status, JSON.stringify(await imported.clone().json())).toBe(200)
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.imported'))
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row.entityId).not.toBeNull()
    const page = await (await changes(row.entityId!)).json()
    expect(page.created).toMatchObject({ by: 'Andi' })
    expect(page.items.map((i: { action: string; changes: unknown[] }) => [i.action, i.changes.length > 0])).toEqual([['student.imported', true]])
  }
})

test('a student added before the system recorded who has no created line', async () => {
  const s = await makeStudent({ nim: '26FBS1005', name: 'Eka', jurusan: 'FBS', level: 'd1' })
  expect(await (await changes(s.profileId)).json()).toMatchObject({ items: [], total: 0, created: null })
})

test('every program of the student and its wisuda record are in one list, each naming its program', async () => {
  const rina = await staff('Rina')
  const s = await makeStudent({ nim: '25FBS1006', name: 'Fajar', jurusan: 'FBS', level: 'd1', intakeYear: 2025 })
  const d2 = await (await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: rina, json: await lanjutBody({ level: 'd2' }) })).json()
  // Data diri changed from the D1 page shows on the D2 page too
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: rina, json: { phone: '081999999999' } })).status).toBe(200)
  const record = await makeCandidate({ profileId: d2.id })
  // A wisuda action's row is about the record, as graduation/actions.ts writes it
  await recordAudit({ actorId: null, action: 'graduation.tandai_bayar', entityType: 'wisuda_record', entityId: record.id, before: { feePaidAt: null }, after: { feePaidAt: '2027-01-01T00:00:00.000Z' } })

  const page = await (await changes(d2.id)).json()
  expect(page.items.map((i: { action: string; level: string }) => [i.action, i.level])).toEqual([
    ['graduation.tandai_bayar', 'd2'],
    ['student.updated', 'd1'],
    ['student.continued', 'd2'],
  ])
  // Viewing D1 gives the same list
  expect((await (await changes(s.profileId)).json()).total).toBe(3)
})

test('ids nobody can read and kasir figures are left out, and the IP address is never sent', async () => {
  const s = await makeStudent({ nim: '26FBS1007', name: 'Gita', jurusan: 'FBS', level: 'd1' })
  const actor = await createUser({ name: 'Rina', roles: ['staf_akademik'] })
  await recordAudit({
    actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: s.profileId, ip: '10.0.0.9',
    before: { magangId: 'x', totalFee: 1, paidAmount: 1, laporanDriveId: 'd', periods: [1], phone: '081', status: 'in_house' },
    after: { magangId: 'y', totalFee: 2, paidAmount: 2, laporanDriveId: 'e', periods: [2], phone: '082', status: 'in_house' },
  })
  const page = await (await changes(s.profileId)).json()
  expect(page.items[0].changes).toEqual([{ field: 'phone', from: '081', to: '082' }])
  expect(JSON.stringify(page)).not.toContain('10.0.0.9')
})

test('a field kept only in before is context, not a change; a Perbaiki of the magang place is named', async () => {
  const s = await makeStudent({ nim: '26FBS1010', name: 'Joko', jurusan: 'FBS', level: 'd1' })
  const actor = await createUser({ name: 'Rina', roles: ['staf_akademik'] })
  const [a, b] = [await makePartner('Hotel A'), await makePartner('Hotel B')]
  // As magang/laporan.ts writes a first upload, and magang/service.ts a Perbaiki of a place
  await recordAudit({ actorId: actor.id, action: 'magang.laporan_uploaded', entityType: 'student', entityId: s.profileId, before: { status: 'in_house' }, after: { laporanDriveId: 'd', laporanName: 'laporan.pdf', laporanReceivedOn: '2026-11-01', outcome: 'menunggu' } })
  await recordAudit({ actorId: actor.id, action: 'magang.fixed', entityType: 'student', entityId: s.profileId, before: { placeId: 'p', partnerId: a.id }, after: { placeId: 'p', partnerId: b.id } })
  const page = await (await changes(s.profileId)).json()
  expect(page.items[0].changes).toEqual([{ field: 'partnerId', from: 'Hotel A', to: 'Hotel B' }])
  // jsonb keeps its own key order, so the order is not checked; the status kept in before is not there
  expect(page.items[1].changes).toHaveLength(3)
  expect(page.items[1].changes).toEqual(expect.arrayContaining([
    { field: 'laporanName', from: null, to: 'laporan.pdf' },
    { field: 'laporanReceivedOn', from: null, to: '2026-11-01' },
    { field: 'outcome', from: null, to: 'menunggu' },
  ]))
})

test('a nilai save names the grader it is about, their dosen by name and the parts that changed', async () => {
  const s = await makeStudent({ nim: '26FBS1011', name: 'Komang', jurusan: 'FBS', level: 'd1' })
  const actor = await createUser({ name: 'Rina', roles: ['staf_akademik'] })
  const sari = await createUser({ name: 'Bu Sari', roles: ['dosen'] })
  // As magang/grades.ts applyGrade writes one save: the role is the same before and after, yet it says whose parts these are
  await recordAudit({
    actorId: actor.id, action: 'magang.nilai_saved', entityType: 'student', entityId: s.profileId,
    before: { exam: 'ujian_laporan', role: 'penguji_1', dosenId: null, kehadiran: null, ujian: 70 },
    after: { exam: 'ujian_laporan', role: 'penguji_1', magangId: 'x', dosenId: sari.id, kehadiran: 80, ujian: 70 },
  })
  const page = await (await changes(s.profileId)).json()
  expect(page.items[0].changes).toHaveLength(3)
  expect(page.items[0].changes).toEqual(expect.arrayContaining([
    { field: 'role', from: null, to: 'penguji_1' },
    { field: 'dosenId', from: null, to: 'Bu Sari' },
    { field: 'kehadiran', from: null, to: 80 },
  ]))
})

test('paging, an unknown student, and who may read it', async () => {
  const s = await makeStudent({ nim: '26FBS1008', name: 'Hana', jurusan: 'FBS', level: 'd1' })
  const actor = await createUser({ roles: ['staf_akademik'] })
  for (const phone of ['081', '082', '083', '084']) {
    await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: s.profileId, before: {}, after: { phone } })
  }
  const second = await (await changes(s.profileId, '?page=2&pageSize=3')).json()
  expect([second.total, second.items.map((i: { changes: { to: string }[] }) => defined(i.changes[0]).to)]).toEqual([4, ['081']])
  // A row about someone else is not theirs
  const other = await makeStudent({ nim: '26FBS1009', name: 'Indra', jurusan: 'FBS', level: 'd1' })
  expect((await (await changes(other.profileId)).json()).total).toBe(0)

  const unknown = await changes('00000000-0000-0000-0000-000000000000')
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'STUDENT_NOT_FOUND'])
  expect((await call(app, 'GET', `/api/students/${s.profileId}/changes`)).status).toBe(401)
  for (const role of ['admin_sistem', 'dosen'] as const) {
    expect((await changes(s.profileId, '', await cookieFor(app, role))).status, role).toBe(403)
  }
  // Pimpinan reads the student page, its Riwayat perubahan included
  expect((await changes(s.profileId, '', await cookieFor(app, 'pimpinan'))).status).toBe(200)
})
