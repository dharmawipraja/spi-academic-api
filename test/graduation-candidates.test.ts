import { expect, test } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { graduationCandidates, graduationResults } from '../src/modules/graduation/schema.ts'
import { uploadLaporan } from '../src/modules/graduation/candidates.ts'
import { files } from '../src/modules/files/schema.ts'
import { magang, magangPlaces } from '../src/modules/magang/schema.ts'
import { undoStepOf } from '../src/modules/magang/service.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, createUser, makeDosen, makePartner, makeStudent as makeAnyStudent, ownerDb } from './helpers.ts'
import { tuitionLunas } from '../src/modules/graduation/status.ts'
import { fakeDrive } from './fake-drive.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { seedGraduate } from '../src/scripts/seed-graduate.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const pdf = (name = 'laporan.pdf') => new File([PDF], name)
// Far in the future, so "before the deadline" holds whenever the suite runs
const OPEN = { paymentDeadline: '2099-03-31' }

const send = (cookie: string, studentProfileId: string, file: File = pdf()) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', file)
  return Promise.resolve(app.request('/api/graduation-candidates', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body }))
}
// A laporan is given to a Training student (or an In house one back from magang), so these tests make a Training one,
// with its ongoing magang at Hotel A, unless they say otherwise
const makeStudent = async (o: Parameters<typeof makeAnyStudent>[0]) => makeAnyStudent({ status: 'training', ...(await placement()), ...o })
const placement = async () => ({ ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
const magangOf = (profileId: string) => db.select().from(magang).where(eq(magang.studentProfileId, profileId))
const finish = async (cookie: string, profileId: string, on: string) =>
  expect(await (await call(app, 'POST', '/api/magang/finish', { cookie, json: { target: { ids: [profileId] }, on } })).json()).toMatchObject({ changed: 1 })
const staffActor = async () => ({ id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null })

test('uploading a laporan makes the student a candidate in the open round', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', totalFee: 20_000_000 })
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(201)
  const c = await res.json()
  expect(c).toMatchObject({ nim: '24FBS1001', name: 'Ayu', jurusanCode: 'FBS', level: 'd1', status: 'belum_bayar', feePaidAt: null, reason: null, tuition: { totalFee: 20_000_000, outstandingBalance: 0, lunas: true } })

  // The file goes to Google Drive, named so staff recognise it there; the server keeps only what finds it
  expect(c.laporan).toEqual({ driveId: 'drive-1', name: '24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', url: 'https://drive.google.com/file/d/drive-1/view', uploadedAt: expect.any(String) })
  expect(fakeDrive.uploads.map((u) => [u.name, u.bytes.length])).toEqual([['24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf', PDF.length]])
  expect(await db.select().from(files)).toEqual([])

  const list = await (await call(app, 'GET', `/api/graduation-rounds/${round.id}/candidates`, { cookie: await cookieFor(app) })).json()
  expect(list.map((x: { id: string }) => x.id)).toEqual([c.id])
})

test('on the deadline day the student joins; the day after, they wait', async () => {
  const round = await makeRound({ paymentDeadline: '2027-03-31' })
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  const actor = await staffActor()
  const onTime = await uploadLaporan({ studentProfileId: a.profileId, file: pdf() }, actor, new Date('2027-03-31T15:00:00Z')) // 23:00 WITA
  const late = await uploadLaporan({ studentProfileId: b.profileId, file: pdf() }, actor, new Date('2027-03-31T16:30:00Z')) // 00:30 WITA the next day
  expect(onTime.status).toBe('belum_bayar')
  expect(late.status).toBe('menunggu')
  const [row] = await db.select().from(graduationCandidates).where(eq(graduationCandidates.id, onTime.id))
  expect(row.roundId).toBe(round.id)
})

test('with no open round, the student waits', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  expect((await (await send(await cookieFor(app), s.profileId)).json()).status).toBe('menunggu')
  const waiting = await (await call(app, 'GET', '/api/graduation-candidates/waiting', { cookie: await cookieFor(app) })).json()
  expect(waiting.map((c: { nim: string }) => c.nim)).toEqual(['24FBS1001'])
})

test('uploading again replaces the laporan', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const cookie = await cookieFor(app)
  const first = await (await send(cookie, s.profileId)).json()
  const second = await (await send(cookie, s.profileId, pdf('revisi.pdf'))).json()
  expect(second.id).toBe(first.id)
  expect(second.laporan.driveId).toBe('drive-2')
  // The old file goes to the Drive trash once the new one is saved
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.laporan_uploaded')).orderBy(auditLogs.id)
  expect(logs).toHaveLength(2)
  expect(logs[0].before).toEqual({ studentStatus: 'training' })
  expect(logs[1].before).toMatchObject({ driveId: 'drive-1' })
  expect(logs[1].after).toMatchObject({ driveId: 'drive-2' })
})

test('when Drive fails or is not set up, nothing is saved', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const cookie = await cookieFor(app)
  fakeDrive.fail = 'unavailable'
  const down = await send(cookie, s.profileId)
  expect([down.status, (await down.json()).error.code]).toEqual([502, 'DRIVE_UNAVAILABLE'])
  fakeDrive.fail = 'not_configured'
  const unset = await send(cookie, s.profileId)
  expect([unset.status, (await unset.json()).error.code]).toEqual([503, 'DRIVE_NOT_CONFIGURED'])
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('when two uploads for one student overlap, the later save wins and the earlier file is trashed', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeDrive.onUpload = async () => {
    await ownerDb.insert(graduationCandidates).values({ studentProfileId: s.profileId, laporanDriveId: 'other', laporanName: 'x.pdf', laporanUploadedAt: new Date() })
  }
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(201)
  expect(fakeDrive.trashed).toEqual(['other'])
  const [row] = await db.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, s.profileId))
  expect(row.laporanDriveId).toBe('drive-1')
})

test("a graduate's laporan can be replaced: only the file changes", async () => {
  const closed = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const done = await makeCandidate({ profileId: s.profileId, roundId: closed.id, status: 'sudah_diwisuda' })
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(201)
  const [row] = await db.select().from(graduationCandidates).where(eq(graduationCandidates.id, done.id))
  expect(row).toMatchObject({ laporanDriveId: 'drive-1', status: 'sudah_diwisuda', roundId: closed.id })
  expect(fakeDrive.trashed).toEqual([done.laporanDriveId])
  expect((await profile(s.profileId)).status).toBe('lulus')
})

test('only a real PDF up to 10 MB is accepted', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const cookie = await cookieFor(app)
  const disguised = await send(cookie, s.profileId, new File([PNG], 'laporan.pdf'))
  expect(disguised.status).toBe(415)
  expect((await send(cookie, s.profileId, new File([PNG], 'laporan.png'))).status).toBe(415)
  const big = new Uint8Array(11 * 1024 * 1024)
  big.set(PDF)
  expect((await send(cookie, s.profileId, new File([big], 'laporan.pdf'))).status).toBe(413)
  expect((await send(cookie, '00000000-0000-4000-8000-000000000000')).status).toBe(404)
  expect(await db.select().from(graduationCandidates)).toEqual([])
  expect(await db.select().from(files)).toEqual([])
  expect(fakeDrive.uploads).toEqual([])
})

test('the Mahasiswa list shows where each student is in wisuda', async () => {
  const round = await makeRound(OPEN)
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  const c = await makeCandidate({ profileId: a.profileId, roundId: round.id })
  const page = await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()
  const byNim = Object.fromEntries(page.items.map((s: { nim: string; graduation: unknown }) => [s.nim, s.graduation]))
  const laporan = { name: 'laporan.pdf', url: `https://drive.google.com/file/d/${c.laporanDriveId}/view`, uploadedAt: c.laporanUploadedAt.toISOString() }
  expect(byNim).toEqual({ '24FBS1001': { roundId: round.id, roundName: 'Gelombang 1 · 2027', status: 'belum_bayar', wisudaStatus: 'bisa_wisuda', feePaid: false, ceremonyAt: null, reason: null, skipped: [], laporan }, '24FBS1002': null })
})

test('the Mahasiswa list names the closed rounds a student skipped', async () => {
  const old = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, roundId: null })
  await db.insert(graduationResults).values({ roundId: old.id, studentProfileId: s.profileId, outcome: 'tidak_ikut', reason: 'Sakit' })
  const page = await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()
  expect(page.items[0].graduation).toMatchObject({ status: 'menunggu', wisudaStatus: 'bisa_wisuda', skipped: [{ roundName: 'Gelombang 2 · 2026', reason: 'Sakit' }] })
})

test('placing a new student waits while a round is being opened or closed', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const actor = await staffActor()
  let done = false
  let upload!: Promise<void>
  // Holds the same lock createRound and closeRound take
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('graduation_rounds'))`)
    upload = uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor).then(() => {
      done = true
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
  })
  await upload
  expect(done).toBe(true)
})

const profile = async (id: string) => (await db.select().from(studentProfiles).where(eq(studentProfiles.id, id)))[0]

test('uploading the laporan makes the student Lulus that WITA day; replacing it keeps the day', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training' })
  const actor = await staffActor()
  await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor, new Date('2027-03-31T16:30:00Z')) // 00:30 WITA, 1 April
  expect(await profile(s.profileId)).toMatchObject({ status: 'lulus', statusSince: '2027-04-01' })
  await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, actor, new Date('2027-05-10T03:00:00Z'))
  expect((await profile(s.profileId)).statusSince).toBe('2027-04-01')
})

test('a Cuti or Keluar student cannot become Lulus', async () => {
  for (const status of ['cuti', 'keluar'] as const) {
    const s = await makeStudent({ nim: `24FBS9${status.length}`, jurusan: 'FBS', level: 'd1', status })
    const res = await send(await cookieFor(app), s.profileId)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'NOT_STUDYING', message: 'Hanya mahasiswa Training, atau In house yang magangnya sudah selesai, yang bisa diluluskan.' })
    expect((await profile(s.profileId)).status).toBe(status)
  }
  expect(fakeDrive.uploads).toEqual([])
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('upload for a returned In house student makes them Lulus', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const cookie = await cookieFor(app)
  await finish(cookie, s.profileId, '2026-10-20')
  expect((await send(cookie, s.profileId)).status).toBe(201)
  expect(await profile(s.profileId)).toMatchObject({ status: 'lulus', statusSince: witaDate(new Date()) })
  // The magang stays as Selesai magang left it; the record keeps the In house day for Batalkan lulus
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: 'selesai', endedOn: '2026-10-20' }])
  expect(await db.select().from(graduationCandidates)).toMatchObject([{ statusSinceBefore: '2026-10-20', magangEndedId: null }])
})

test('upload for an In house student without a finished magang answers MAGANG_REQUIRED', async () => {
  const never = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  // Training, then Cuti (the magang stopped as Berhenti), then In house again
  const stopped = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const cookie = await cookieFor(app)
  for (const json of [{ status: 'cuti', statusReason: 'Sakit', statusSince: '2026-03-01' }, { status: 'in_house', statusSince: '2026-04-01' }]) {
    expect((await call(app, 'PATCH', `/api/students/${stopped.profileId}`, { cookie, json })).status).toBe(200)
  }
  for (const s of [never, stopped]) {
    const res = await send(cookie, s.profileId)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'MAGANG_REQUIRED', message: 'Mahasiswa ini belum magang, atau magangnya berhenti. Mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Selesai magang.' })
    expect((await profile(s.profileId)).status).toBe('in_house')
  }
  expect(fakeDrive.uploads).toEqual([])
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('upload for a Training student ends the magang as selesai on the upload day', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  await uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, await staffActor(), new Date('2026-03-31T16:30:00Z')) // 00:30 WITA, 1 April
  const [m] = await magangOf(s.profileId)
  expect(m).toMatchObject({ startedOn: '2026-02-01', endedOn: '2026-04-01', endedAs: 'selesai' })
  expect(await profile(s.profileId)).toMatchObject({ status: 'lulus', statusSince: '2026-04-01' })
  // Kept for Batalkan lulus: the magang the upload ended, and the Training day
  expect(await db.select().from(graduationCandidates)).toMatchObject([{ magangEndedId: m.id, statusSinceBefore: '2026-02-01' }])
  // Audited on the student, as every magang write is
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.finished'))).toMatchObject([{ entityType: 'student', entityId: s.profileId }])
})

test('upload refuses a Training student whose current place begins after the upload day, or who has no ongoing magang, before the file goes to Drive', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const cookie = await cookieFor(app)
  const moved = await call(app, 'POST', '/api/magang/move', { cookie, json: { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-05-01' } })
  expect((await moved.json()).changed).toBe(1)
  // A Selesai on the upload day would end the magang before its current place began
  await expect(uploadLaporan({ studentProfileId: s.profileId, file: pdf() }, await staffActor(), new Date('2026-04-15T03:00:00Z'))).rejects.toMatchObject({
    status: 400, code: 'BEFORE_MAGANG_START', message: 'Tempat magang terakhir mahasiswa ini baru dimulai setelah hari laporan diunggah, jadi magangnya belum bisa diselesaikan. Perbaiki tanggal tempat magangnya dulu.',
  })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-02-01' })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: null }])

  // Training with no magang record (broken data): nothing to end, so no Lulus that Batalkan lulus could not undo
  const bare = await makeAnyStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', status: 'training' })
  const res = await send(cookie, bare.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error).toMatchObject({ code: 'MAGANG_REQUIRED', message: expect.stringContaining('tidak punya magang yang berjalan') })
  expect((await profile(bare.profileId)).status).toBe('training')
  expect(await db.select().from(graduationCandidates)).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.laporan_uploaded'))).toEqual([])
  // Both were refused on the first look, so no file reached Drive
  expect(fakeDrive.uploads).toEqual([])
  expect(fakeDrive.trashed).toEqual([])
})

// The same magang refusals again after the lock: the first look passed, then the magang changed while the file went to Drive
test('a magang that ends, or a place that begins after the upload day, while the laporan goes to Drive is refused and the file is trashed', async () => {
  const actor = await staffActor()
  const uploadOn = new Date('2026-04-15T03:00:00Z')
  const ended = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  fakeDrive.onUpload = async () => { await ownerDb.update(magang).set({ endedOn: '2026-03-01', endedAs: 'berhenti' }).where(eq(magang.studentProfileId, ended.profileId)) }
  await expect(uploadLaporan({ studentProfileId: ended.profileId, file: pdf() }, actor, uploadOn)).rejects.toMatchObject({ status: 409, code: 'MAGANG_REQUIRED' })
  const moved = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const [m] = await magangOf(moved.profileId)
  const later = await makePartner('Hotel B')
  fakeDrive.onUpload = async () => { await ownerDb.insert(magangPlaces).values({ magangId: m.id, partnerId: later.id, since: '2026-05-01' }) }
  await expect(uploadLaporan({ studentProfileId: moved.profileId, file: pdf() }, actor, uploadOn)).rejects.toMatchObject({ status: 400, code: 'BEFORE_MAGANG_START' })
  expect(fakeDrive.trashed).toEqual(['drive-1', 'drive-2'])
  expect(await db.select().from(graduationCandidates)).toEqual([])
  for (const s of [ended, moved]) expect((await profile(s.profileId)).status).toBe('training')
})

test('a student set to Cuti during the upload is refused and the file is trashed', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeDrive.onUpload = async () => { await ownerDb.update(studentProfiles).set({ status: 'cuti' }).where(eq(studentProfiles.id, s.profileId)) }
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NOT_STUDYING')
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

const cancel = async (studentProfileId: string) =>
  call(app, 'POST', '/api/graduation-candidates/cancel-lulus', { cookie: await cookieFor(app), json: { studentProfileId } })

test('cancel lulus after a Training upload reopens the magang and returns to Training', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  await send(await cookieFor(app), s.profileId)
  expect(await profile(s.profileId)).toMatchObject({ status: 'lulus', statusSince: witaDate(new Date()) })
  expect((await cancel(s.profileId)).status).toBe(204)
  // With the day Training began, and the same magang ongoing again
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-02-01' })
  expect(await magangOf(s.profileId)).toMatchObject([{ startedOn: '2026-02-01', endedOn: null, endedAs: null }])
  expect(await db.select().from(graduationCandidates)).toEqual([])
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  // The audit row names the magang it reopened
  const [m] = await magangOf(s.profileId)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.lulus_cancelled'))).toMatchObject([{ after: { status: 'training', statusSince: '2026-02-01', magangReopened: m.id } }])
})

test('cancel lulus after a returned upload returns to In house with its sejak', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const cookie = await cookieFor(app)
  await finish(cookie, s.profileId, '2026-10-20')
  await send(cookie, s.profileId)
  expect((await cancel(s.profileId)).status).toBe(204)
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  // Back where Selesai magang left them: the magang still Selesai, and Batalkan selesai magang offered again
  expect(await magangOf(s.profileId)).toMatchObject([{ endedOn: '2026-10-20', endedAs: 'selesai' }])
  expect(await undoStepOf(db, s.profileId)).toBe('selesai')
  expect(await db.select().from(graduationCandidates)).toEqual([])
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.lulus_cancelled'))).toMatchObject([{ after: { status: 'in_house', statusSince: '2026-10-20', magangReopened: null } }])
})

test('Batalkan lulus reopens only the student\'s own magang', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const other = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const cookie = await cookieFor(app)
  await send(cookie, s.profileId)
  await finish(cookie, other.profileId, '2026-10-20')
  // Broken data, written past the API (the data check names it): the wisuda record points at another student's magang
  const [theirs] = await magangOf(other.profileId)
  await ownerDb.update(graduationCandidates).set({ magangEndedId: theirs.id }).where(eq(graduationCandidates.studentProfileId, s.profileId))
  expect((await cancel(s.profileId)).status).toBe(500)
  expect(await magangOf(other.profileId)).toMatchObject([{ endedOn: '2026-10-20', endedAs: 'selesai' }])
  expect(await profile(other.profileId)).toMatchObject({ status: 'in_house' })
  expect(await profile(s.profileId)).toMatchObject({ status: 'lulus' })
  expect(await db.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, s.profileId))).toHaveLength(1)
})

test('Batalkan lulus still answers 204 when Drive cannot be had to trash the laporan', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await send(await cookieFor(app), s.profileId)
  fakeDrive.notSetUp = true
  expect((await cancel(s.profileId)).status).toBe(204)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training' })
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('Batalkan lulus is refused once the fee is ticked, the student is past Bisa wisuda, or has a Status alumni', async () => {
  const round = await makeRound(OPEN)
  const mk = async (n: number, c: Partial<Parameters<typeof makeCandidate>[0]>, alumni = false) => {
    const s = await makeStudent({ nim: `24FBS100${n}`, jurusan: 'FBS', level: 'd1', totalFee: 0, ...(alumni ? { status: 'lulus', alumniStatus: 'alumni' } : {}) })
    await makeCandidate({ profileId: s.profileId, roundId: round.id, ...c })
    return s.profileId
  }
  for (const id of [await mk(1, { feePaid: true }), await mk(2, { status: 'wisuda', feePaid: true }), await mk(3, { status: 'tidak_ikut', reason: 'x' }), await mk(4, {}, true)]) {
    const res = await cancel(id)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('LULUS_LOCKED')
    expect((await profile(id)).status).toBe('lulus')
  }
  // Not Lulus at all, and Lulus without a wisuda record
  const inHouse = await makeStudent({ nim: '24FBS1005', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  const bare = await makeStudent({ nim: '24FBS1006', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  for (const [id, status] of [[inHouse.profileId, 'in_house'], [bare.profileId, 'lulus']]) {
    const res = await cancel(id)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('LULUS_LOCKED')
    expect((await profile(id)).status).toBe(status)
  }
})

test('Batalkan lulus reopens the magang only under a pembimbing who is still an active dosen', async () => {
  const place = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id }
  // Mulai unknown, as an import without Sejak leaves it
  const s = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', ...place })
  await send(await cookieFor(app), s.profileId)
  await db.update(users).set({ isActive: false }).where(eq(users.id, place.supervisorId))
  const gone = await cancel(s.profileId)
  expect(gone.status).toBe(400)
  // Ganti pembimbing does not reach a Lulus student, so the message names the dosen and who can switch them back on (ruling R15)
  expect((await gone.json()).error).toMatchObject({
    code: 'NOT_A_LECTURER', message: 'Dosen pembimbing magangnya, Pak Budi, sudah tidak aktif, jadi mahasiswa ini tidak bisa kembali Training. Minta Admin Sistem mengaktifkan lagi akun dosen itu atau memberinya peran Dosen lagi, lalu coba lagi.',
  })
  expect((await profile(s.profileId)).status).toBe('lulus')
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: 'selesai' }])
  expect(await db.select().from(graduationCandidates)).toHaveLength(1)
  expect(fakeDrive.trashed).toEqual([])

  // The graduate's magang gets another pembimbing (written directly here), and the cancel goes through
  const next = await makeDosen({ name: 'Bu Sari' })
  await db.update(magang).set({ supervisorId: next.id }).where(eq(magang.studentProfileId, s.profileId))
  expect((await cancel(s.profileId)).status).toBe(204)
  // Training's Sejak is its Mulai, still unknown: no day is made up
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: null })
  expect(await magangOf(s.profileId)).toMatchObject([{ endedAs: null, supervisorId: next.id }])
})

test('Batalkan lulus is refused when the person already studies another program', async () => {
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: d1.profileId })
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  const res = await cancel(d1.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('ANOTHER_PROFILE_ACTIVE')
  expect((await profile(d1.profileId)).status).toBe('lulus')
  expect(await db.select().from(graduationCandidates)).toHaveLength(1)
  expect(fakeDrive.trashed).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.lulus_cancelled'))).toEqual([])
})

// The seeds and the practice copy can't reach Drive, so they make graduates with seedGraduate; it must leave what the upload leaves
test('a graduate made by seedGraduate looks like one made by uploading the laporan on the same day', async () => {
  const round = await makeRound({ paymentDeadline: '2026-04-30' })
  const uploaded = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  const seeded = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', statusSince: '2026-02-01' })
  await uploadLaporan({ studentProfileId: uploaded.profileId, file: pdf() }, await staffActor(), new Date('2026-04-01T03:00:00Z'))
  await seedGraduate(db, { profileId: seeded.profileId, uploadedOn: '2026-04-01', round: { id: round.id, paymentDeadline: '2026-04-30' }, laporanName: 'Laporan.pdf' })
  const shape = async (profileId: string) => {
    const [c] = await db.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, profileId))
    const [m] = await magangOf(profileId)
    const { status, statusSince } = await profile(profileId)
    return {
      student: { status, statusSince },
      candidate: { status: c.status, roundId: c.roundId, feePaidAt: c.feePaidAt, statusSinceBefore: c.statusSinceBefore, endedOwnMagang: c.magangEndedId === m.id },
      magang: { startedOn: m.startedOn, endedOn: m.endedOn, endedAs: m.endedAs },
    }
  }
  expect(await shape(uploaded.profileId)).toEqual({
    student: { status: 'lulus', statusSince: '2026-04-01' },
    candidate: { status: 'calon', roundId: round.id, feePaidAt: null, statusSinceBefore: '2026-02-01', endedOwnMagang: true },
    magang: { startedOn: '2026-02-01', endedOn: '2026-04-01', endedAs: 'selesai' },
  })
  expect(await shape(seeded.profileId)).toEqual(await shape(uploaded.profileId))
})

test('a student who still owes biaya kuliah, or whose Total bayar is belum diisi, cannot become Lulus', async () => {
  const owes = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: 500_000 })
  const blank = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', totalFee: null })
  for (const s of [owes, blank]) {
    const res = await send(await cookieFor(app), s.profileId)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('TUITION_UNPAID')
    expect((await profile(s.profileId)).status).toBe('training')
  }
  expect(fakeDrive.uploads).toEqual([])
  expect(await db.select().from(graduationCandidates)).toEqual([])
  // Paid in full, the same student graduates
  await db.update(students).set({ paidAmount: 20_000_000 }).where(eq(students.id, owes.studentId))
  expect((await send(await cookieFor(app), owes.profileId)).status).toBe(201)
  expect((await profile(owes.profileId)).status).toBe('lulus')
})

test('a payment taken back during the upload is refused and the file is trashed', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000 })
  fakeDrive.onUpload = async () => { await ownerDb.update(students).set({ paidAmount: 19_000_000 }).where(eq(students.id, s.studentId)) }
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('TUITION_UNPAID')
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  expect((await profile(s.profileId)).status).toBe('training')
})

test('cancel lulus restores an unknown Training Sejak as unknown', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await send(await cookieFor(app), s.profileId)
  expect((await cancel(s.profileId)).status).toBe(204)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: null })
  expect(await magangOf(s.profileId)).toMatchObject([{ startedOn: null, endedOn: null, endedAs: null }])
})

test('a Lulus student without a wisuda record can\'t exist: the rule names it and a laporan is not taken for one', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '22FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2023-09-01', totalFee: 0 })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([expect.stringContaining('Lulus without a wisuda record')])
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NOT_STUDYING')
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('the database refuses Wisuda without the wisuda fee ticked', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const c = await makeCandidate({ profileId: s.profileId, roundId: round.id })
  for (const status of ['wisuda', 'sudah_diwisuda'] as const) {
    await expect(db.update(graduationCandidates).set({ status }).where(eq(graduationCandidates.id, c.id))).rejects.toMatchObject({ cause: { constraint_name: 'graduation_candidates_wisuda_paid' } })
  }
  await db.update(graduationCandidates).set({ status: 'wisuda', feePaidAt: new Date() }).where(eq(graduationCandidates.id, c.id))
  await expect(db.update(graduationCandidates).set({ feePaidAt: null }).where(eq(graduationCandidates.id, c.id))).rejects.toMatchObject({ cause: { constraint_name: 'graduation_candidates_wisuda_paid' } })
})

test('an overpaid student is lunas, one with no total is not', () => {
  expect(tuitionLunas({ totalFee: 1000, outstandingBalance: -500 })).toBe(true)
  expect(tuitionLunas({ totalFee: null, outstandingBalance: null })).toBe(false)
})

const kasirSays = (nim: string, totalFee: number, paidAmount: number) => {
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim, name: 'Ayu', totalFee, paidAmount }]
}

test('upload reads kasir first', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: 1_000 })
  kasirSays('24FBS1001', 20_000_000, 20_000_000)
  expect((await send(await cookieFor(app), s.profileId)).status).toBe(201)
  expect((await profile(s.profileId)).status).toBe('lulus')
})

test('upload with kasir down decides on the copy', async () => {
  fakeKasir.configured = true
  fakeKasir.down = true
  const paid = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000 })
  const owes = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: 1_000 })
  expect((await send(await cookieFor(app), paid.profileId)).status).toBe(201)
  const res = await send(await cookieFor(app), owes.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('TUITION_UNPAID')
  expect(fakeKasir.calls).toBeGreaterThan(0)
})

test('an overpaid student can be luluskan', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: -500 })
  expect((await send(await cookieFor(app), s.profileId)).status).toBe(201)
})
