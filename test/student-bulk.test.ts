import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { addStep } from '../src/modules/students/periods.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { call, cookieFor, loginAs, makeDosen, makePartner, makeStudent, ownerDb, profileOf } from './helpers.ts'
import { makeCandidate } from './graduation-helpers.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
let cookie: string

beforeEach(async () => {
  cookie = await cookieFor(app)
})

const post = (path: string, body: unknown, c = cookie) => call(app, 'POST', `/api/students/bulk-status${path}`, { cookie: c, json: body })
const statusOf = async (id: string) => defined(await profileOf(id)).status
const audits = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))

test('preview and apply agree for a filter', async () => {
  const d1 = { jurusan: 'FBS', level: 'd1' as const, intakeYear: 2026 }
  await makeStudent({ nim: '26FBS1001', ...d1 })
  await makeStudent({ nim: '26FBS1002', ...d1 })
  await makeStudent({ nim: '26FBS1003', ...d1 })
  await makeStudent({ nim: '26FBS1004', ...d1, status: 'cuti' })
  const old = await makeStudent({ nim: '25FBS2001', jurusan: 'FBS', level: 'd1', intakeYear: 2025 })
  const body = { target: { filter: { intakeYear: ['2026'], level: ['d1'] } }, status: 'keluar', reason: 'Angkatan dibubarkan' }

  const preview = await post('/preview', { target: body.target, status: body.status })
  expect(preview.status).toBe(200)
  expect(await preview.json()).toEqual({ total: 4, byStatus: [{ status: 'in_house', count: 3 }, { status: 'cuti', count: 1 }], changing: 4, skipped: [] })

  const res = await post('', body)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ changed: 4, skipped: [] })
  expect(await statusOf(old.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(4)
  expect(rows.every((r) => r.entityType === 'student' && (r.after as { status: string }).status === 'keluar')).toBe(true)
  expect(rows.map((r) => (r.before as { status: string }).status).sort()).toEqual(['cuti', 'in_house', 'in_house', 'in_house'])
})

test('selected ids change only those students, and unchanged rows are not audited', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'keluar', reason: 'Pindah kampus' })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [a.profileId], skipped: [] })
  expect(await statusOf(a.profileId)).toBe('keluar')
  expect(await statusOf(c.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(1)
  expect(defined(rows[0]).entityId).toBe(a.profileId)
  expect(defined(rows[0]).before).toEqual({ status: 'in_house', statusSince: null })
  expect(defined(rows[0]).after).toEqual({ status: 'keluar', statusSince: witaDate(new Date()), statusReason: 'Pindah kampus' })
})

test('a change that would give one person two current profiles skips that entry and changes the rest', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  const b = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', status: 'keluar', userId: a.userId })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const res = await post('', { target: { ids: [b.profileId, c.profileId] }, status: 'in_house' })
  expect(await res.json()).toEqual({
    changed: 1, changedIds: [c.profileId],
    skipped: [{ id: b.profileId, nim: '26FBS1001', name: 'Test User', reason: 'ANOTHER_PROFILE_ACTIVE', message: 'Sudah punya data program lain yang In house, Magang atau Cuti. Ubah status data itu dulu.' }],
  })
  expect([await statusOf(b.profileId), await statusOf(c.profileId)]).toEqual(['keluar', 'in_house'])
})

test('of two targeted profiles of one person, one becomes current and the other is skipped', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const b = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', status: 'keluar', userId: a.userId })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'cuti', reason: 'Sakit' })
  const body = await res.json()
  expect([body.changed, body.skipped.map((k: { reason: string }) => k.reason)]).toEqual([1, ['ANOTHER_PROFILE_ACTIVE']])
  expect([await statusOf(a.profileId), await statusOf(b.profileId)].sort()).toEqual(['cuti', 'keluar'])
})

test('bad bodies and other roles', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  expect((await post('', { target: { ids: [] }, status: 'keluar' })).status).toBe(422)
  // At most 2,000 ids in one change
  expect((await post('/preview', { target: { ids: Array.from({ length: 2001 }, () => crypto.randomUUID()) }, status: 'keluar' })).status).toBe(422)
  expect((await post('/preview', { target: { ids: [a.profileId, a.profileId] }, status: 'keluar' })).status).toBe(422)
  for (const status of ['lulus', 'alumni']) {
    expect((await post('', { target: { ids: [a.profileId] }, status })).status).toBe(422)
    expect((await post('/preview', { target: { ids: [a.profileId] }, status })).status).toBe(422)
  }
  const keu = await cookieFor(app, 'pimpinan')
  expect((await post('', { target: { ids: [a.profileId] }, status: 'keluar' }, keu)).status).toBe(403)
  expect((await post('/preview', { target: { ids: [a.profileId] }, status: 'keluar' }, keu)).status).toBe(403)
})

test('ids and filter together are rejected', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [s.profileId], filter: {} }, status: 'keluar' })
  expect(res.status).toBe(422)
  expect(await statusOf(s.profileId)).toBe('in_house')
})

test('Lulus students are skipped and named', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu' })
  const b = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Budi', status: 'lulus' })
  const body = { target: { ids: [a.profileId, b.profileId] }, status: 'cuti', reason: 'Sakit' }
  expect((await (await post('/preview', { target: body.target, status: body.status })).json()).changing).toBe(1)
  expect(await (await post('', body)).json()).toEqual({
    changed: 1, changedIds: [a.profileId],
    skipped: [{ id: b.profileId, nim: '25FBS1001', name: 'Budi', reason: 'STATUS_LOCKED', message: 'Sudah Lulus, jadi statusnya tidak diubah lewat Ubah status. Bila Lulus-nya keliru, pakai Urungkan lulus di halaman mahasiswa.' }],
  })
  expect(await statusOf(b.profileId)).toBe('lulus')
})

const rowOf = profileOf

test('the preview takes the apply\'s day and reason and names the same skips, so its count is the result\'s (ruling R6)', async () => {
  // One person with two entries: a Keluar D1 and a Cuti D2. Only one program may be In house at a time.
  const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', status: 'keluar' })
  const d2 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId, status: 'cuti' })
  const late = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', name: 'Budi', status: 'cuti', statusSince: '2026-10-01' })
  const lulus = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', name: 'Citra', status: 'lulus' })
  const naik = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', name: 'Dewi', status: 'naik_program' })
  const fine = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', name: 'Eka', status: 'cuti', statusSince: '2026-08-01' })
  const body = { target: { ids: [d1.profileId, d2.profileId, late.profileId, lulus.profileId, naik.profileId, fine.profileId] }, status: 'in_house', since: '2026-09-01' }
  const preview = await post('/preview', body)
  expect(preview.status, await preview.clone().text()).toBe(200)
  const counted = await preview.json()
  const applied = await (await post('', body)).json()
  expect(counted.skipped).toEqual(applied.skipped)
  expect([counted.changing, applied.changed]).toEqual([2, 2])
  expect(applied.changedIds.sort()).toEqual([d2.profileId, fine.profileId].sort())
  expect(applied.skipped).toEqual(expect.arrayContaining([
    { id: d1.profileId, nim: '25FBS1001', name: 'Ayu', reason: 'ANOTHER_PROFILE_ACTIVE', message: 'Sudah punya data program lain yang In house, Magang atau Cuti. Ubah status data itu dulu.' },
    { id: late.profileId, nim: '26FBS1001', name: 'Budi', reason: 'PERIOD_DATE', message: 'Statusnya sekarang sejak 1 Okt 2026. Pilih tanggal pada atau setelahnya.' },
    { id: lulus.profileId, nim: '24FBS1001', name: 'Citra', reason: 'STATUS_LOCKED', message: 'Sudah Lulus, jadi statusnya tidak diubah lewat Ubah status. Bila Lulus-nya keliru, pakai Urungkan lulus di halaman mahasiswa.' },
    { id: naik.profileId, nim: '24FBS1002', name: 'Dewi', reason: 'STATUS_LOCKED', message: 'Sudah Naik program, jadi statusnya tidak diubah di sini. Ubah status di data programnya yang baru.' },
  ]))
  // A Keluar needs its reason in the apply; the preview takes it too, and counts without it while it is being typed
  const keluar = { target: { ids: [fine.profileId] }, status: 'keluar', since: '2026-09-01' }
  expect((await post('/preview', keluar)).status).toBe(200)
  expect((await post('/preview', { ...keluar, reason: 'Pindah' })).status).toBe(200)
})

test('Cuti and Keluar need a reason; it is kept with the day given, and dropped when the students come back', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const target = { ids: [a.profileId, b.profileId] }
  for (const status of ['cuti', 'keluar']) {
    expect((await post('', { target, status })).status).toBe(422)
    expect((await post('', { target, status, reason: '   ' })).status).toBe(422)
  }
  expect((await post('', { target, status: 'cuti', reason: 'Sakit', since: 'kemarin' })).status).toBe(422)
  expect(await statusOf(a.profileId)).toBe('in_house')

  expect((await post('', { target, status: 'cuti', reason: ' Sakit lama ', since: '2026-10-01' })).status).toBe(200)
  for (const s of [a, b]) expect(await rowOf(s.profileId)).toMatchObject({ status: 'cuti', statusReason: 'Sakit lama', statusSince: '2026-10-01' })
  // Back In house: today, and the reason goes even if one is sent
  expect((await post('', { target, status: 'in_house', reason: 'Sudah sembuh' })).status).toBe(200)
  for (const s of [a, b]) expect(await rowOf(s.profileId)).toMatchObject({ status: 'in_house', statusReason: null, statusSince: witaDate(new Date()) })
})

test('Training is never set in bulk: Mulai magang starts it, and nobody changes', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const res = await post('', { target: { ids: [s.profileId] }, status: 'training' })
  expect([res.status, (await res.json()).error.code]).toEqual([400, 'USE_MULAI_MAGANG'])
  expect(await statusOf(s.profileId)).toBe('cuti')
  expect(await audits()).toHaveLength(0)
})

test('the preview agrees with the apply: a Training row going to In house is skipped, and a Training target answers USE_MULAI_MAGANG', async () => {
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  const t = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-09-01', ...placed })
  const c = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const target = { ids: [t.profileId, c.profileId] }
  expect(await (await post('/preview', { target, status: 'in_house' })).json()).toEqual({ total: 2, byStatus: [{ status: 'training', count: 1 }, { status: 'cuti', count: 1 }], changing: 1, skipped: [expect.objectContaining({ nim: '26FBS1001', reason: 'SEDANG_MAGANG' })] })
  expect(await (await post('', { target, status: 'in_house' })).json()).toMatchObject({ changed: 1, skipped: [{ nim: '26FBS1001', reason: 'SEDANG_MAGANG' }] })
  // The apply refuses Training as a target, so the count before it does too
  const preview = await post('/preview', { target, status: 'training' })
  expect([preview.status, (await preview.json()).error.code]).toEqual([400, 'USE_MULAI_MAGANG'])
})

test('students set to Keluar in bulk are signed out', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const session = await loginAs(app, s)
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(200)
  await post('', { target: { ids: [s.profileId] }, status: 'keluar', reason: 'Mengundurkan diri' })
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
})

test('a person who continued to another program: their Lulus row is skipped and the current one changes', async () => {
  const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', status: 'lulus' })
  const d2 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  const other = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const body = { target: { ids: [d1.profileId, d2.profileId, other.profileId] }, status: 'cuti', reason: 'Sakit' }
  expect(await (await post('', body)).json()).toMatchObject({ changed: 2, skipped: [{ id: d1.profileId, nim: '25FBS1001', name: 'Ayu', reason: 'STATUS_LOCKED' }] })
  expect([await statusOf(d1.profileId), await statusOf(d2.profileId), await statusOf(other.profileId)]).toEqual(['lulus', 'cuti', 'cuti'])
  // The same through a filter that matches both rows of the person
  expect(await (await post('', { target: { filter: { search: '25FBS1001' } }, status: 'in_house' })).json()).toMatchObject({ changed: 1, changedIds: [d2.profileId], skipped: [{ id: d1.profileId, reason: 'STATUS_LOCKED' }] })
})

// The status lives in status_periods, not on the row the action locks: after waiting for that lock, the rows are read
// again under the same filter, so a student who stopped matching meanwhile is left out
test('a student set to Keluar while a filtered bulk action waits for the lock is left out of it', async () => {
  const leaving = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const staying = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  let lockTaken!: () => void, release!: () => void
  const taken = new Promise<void>((r) => (lockTaken = r))
  const released = new Promise<void>((r) => (release = r))
  const other = ownerDb.transaction(async (tx) => {
    await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, leaving.profileId)).for('no key update')
    await addStep(tx, leaving.profileId, { status: 'keluar', startedOn: witaDate(new Date()), reason: 'Pindah kampus' })
    lockTaken()
    await released
  })
  await taken
  const bulk = post('', { target: { filter: { status: ['in_house'] } }, status: 'cuti', reason: 'Sakit' })
  // Long enough for the bulk action to reach the lock and wait on it
  await new Promise((r) => setTimeout(r, 300))
  release()
  await other
  expect(await (await bulk).json()).toEqual({ changed: 1, changedIds: [staying.profileId], skipped: [] })
  expect(await statusOf(leaving.profileId)).toBe('keluar')
})

test('a Lulus skip names the Urungkan of the step that made the Lulus', async () => {
  const s = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Budi' })
  await makeCandidate({ profileId: s.profileId, via: 'unggah' })
  const res = await (await post('', { target: { ids: [s.profileId] }, status: 'cuti', reason: 'Sakit' })).json()
  expect(res.skipped).toEqual([{ id: s.profileId, nim: '25FBS1001', name: 'Budi', reason: 'STATUS_LOCKED',
    message: 'Sudah Lulus, jadi statusnya tidak diubah lewat Ubah status. Bila Lulus-nya keliru, pakai Urungkan unggah laporan di halaman mahasiswa.' }])
})

test('a bulk change leaves the payment figures and their Diperbarui date alone', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const at = new Date('2026-11-01T02:00:00Z')
  await db.update(students).set({ totalFee: 20_000_000, paidAmount: 5_000_000, balanceUpdatedAt: at }).where(eq(students.id, s.studentId))
  expect(await (await post('', { target: { ids: [s.profileId] }, status: 'cuti', reason: 'Sakit' })).json()).toMatchObject({ changed: 1 })
  const [row] = await db.select().from(students).where(eq(students.id, s.studentId))
  expect(row).toMatchObject({ totalFee: 20_000_000, paidAmount: 5_000_000, balanceUpdatedAt: at })
})
