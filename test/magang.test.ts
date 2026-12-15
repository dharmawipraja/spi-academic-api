// Magang as its own record (spec 2026-11-18 §5): Mulai magang starts one, Kembali dari tempat magang or a status change
// out of Training ends it, and the Magang lists read the latest one; Pindah tempat, Ganti dosen pembimbing, Perbaiki and
// Urungkan the last step change it.
import { eq, getTableColumns, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { RULES, checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { latestMagang, magangPlaces } from '../src/modules/magang/schema.ts'
import { insertMagang, undoStepOf } from '../src/modules/magang/service.ts'
import { magangStateSql } from '../src/modules/magang/state.ts'
import { addStep } from '../src/modules/students/periods.ts'
import { currentPeriods, studentProfiles } from '../src/modules/students/schema.ts'
import { STUDENT_COLUMNS } from '../src/modules/students/service.ts'
import { wisudaRecords } from '../src/modules/graduation/schema.ts'
import { aspects, call, cookieFor, createUser, graduateWithNilai, lanjutBody, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, sheetFile, studentView, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const q = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))] as Record<string, unknown>[]
// The profile with the Tempat magang and dosen pembimbing the lists read (latest_magang)
const profile = async (id: string) => firstRow(await db.select({ ...getTableColumns(studentProfiles), status: currentPeriods.status, statusSince: currentPeriods.since, statusReason: currentPeriods.reason, ojtPartnerId: latestMagang.partnerId, supervisorId: latestMagang.supervisorId })
  .from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, id)), 'profile')
// Mulai is the first place's day: the magang row holds no copy of it
const magangOf = (id: string) => q(sql`select (select pl.started_on from magang_places pl where pl.magang_id = m.id order by pl.started_on nulls first limit 1) as started_on,
  m.ended_on, m.ended_as, m.supervisor_id from magang m where m.student_profile_id = ${id} order by m.created_at`)
const magangIds = async (id: string) => (await q(sql`select id from magang where student_profile_id = ${id} order by created_at`)).map((r) => r.id as string)
const periodRows = (id: string) => q(sql`select seq, status, started_on, magang_id from status_periods where student_profile_id = ${id} order by seq`)
const start = async (body: unknown, cookie?: string) => call(app, 'POST', '/api/magang/start', { cookie: cookie ?? (await cookieFor(app)), json: body })
const setup = async () => ({ hotel: await makePartner('Hotel A'), dosen: await makeDosen({ name: 'Bu Sari' }) })
// A skip as the result names it; the message says what happened and what to do, in staff words
const skip = (s: { profileId: string }, nim: string, reason: string, message: unknown = expect.any(String), name = 'Test User') => ({ id: s.profileId, nim, name, reason, message })
const stale = (s: { profileId: string }, nim: string, name = 'Test User') => skip(s, nim, 'LANGKAH_BERUBAH', 'Langkah magang terakhirnya sudah berubah. Muat ulang halaman, lalu coba lagi.', name)

test('Mulai magang creates a running magang, Training since the given day, with its first place dated that day', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  const res = await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-11-01' })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toEqual([{ started_on: '2026-11-01', ended_on: null, ended_as: null, supervisor_id: dosen.id }])
  // Mulai is stored once, as the first place's day; the app never makes an undated place or an imported magang
  expect(await q(sql`select column_name from information_schema.columns where table_name = 'magang' and column_name in ('started_on', 'since_before')`)).toEqual([])
  expect(await q(sql`select pl.partner_id, pl.started_on, m.from_import from magang_places pl join magang m on m.id = pl.magang_id where m.student_profile_id = ${s.profileId}`))
    .toEqual([{ partner_id: hotel.id, started_on: '2026-11-01', from_import: false }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-11-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.started'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  // The student as the lists read it
  const summary = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(summary).toMatchObject({ status: 'training', magang: { state: 'sedang', startedOn: '2026-11-01', endedOn: null, placeSince: '2026-11-01' }, ojtPartner: { id: hotel.id, name: 'Hotel A' }, supervisor: { id: dosen.id, name: 'Bu Sari' } })
})

test('start without a day starts today', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  expect((await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).status).toBe(200)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: witaDate(new Date()) })
  expect(defined((await magangOf(s.profileId))[0]).started_on).toBe(witaDate(new Date()))
})

test('start skips and names students who are not In house, saying what to do', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const onLeave = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', status: 'cuti' })
  const res = await start({ target: { ids: [a.profileId, onLeave.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [a.profileId], skipped: [skip(onLeave, '26FBS1002', 'BUKAN_IN_HOUSE', 'Statusnya Cuti. Ubah statusnya ke In house dulu, lalu mulai magang.', 'Budi')] })
  expect(await profile(onLeave.profileId)).toMatchObject({ status: 'cuti', ojtPartnerId: null, supervisorId: null })
  expect(await magangOf(onLeave.profileId)).toEqual([])
  // Already in magang: pointed at Pindah tempat
  expect((await (await start({ target: { ids: [a.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).json()).skipped)
    .toEqual([skip(a, '26FBS1001', 'BUKAN_IN_HOUSE', 'Sudah sedang magang. Untuk tempat lain, pakai Pindah tempat.')])
  // A filter reaches every match the same way, the Magang page's Belum magang list included
  const b = await makeStudent({ nim: '26FBS1003', ...fbs })
  expect(await (await start({ target: { filter: { magang: ['belum'] } }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).json()).toEqual({ changed: 1, changedIds: [b.profileId], skipped: [] })
  expect((await profile(b.profileId)).status).toBe('training')
})

test('start refuses a dosen pembimbing who is not an active dosen, an unknown Tempat magang and a day after today', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const target = { ids: [a.profileId] }
  const gone = await makeDosen({ name: 'Pak Lama', isActive: false })
  const notDosen = await start({ target, ojtPartnerId: hotel.id, supervisorId: gone.id })
  expect([notDosen.status, (await notDosen.json()).error]).toEqual([400, { code: 'NOT_A_LECTURER', message: 'Pak Lama bukan dosen aktif. Pilih dosen lain.' }])
  const unknown = await start({ target, ojtPartnerId: crypto.randomUUID(), supervisorId: dosen.id })
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  const future = await start({ target, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: tomorrow })
  expect([future.status, (await future.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  // Both are needed, and a typed name is not a Tempat magang
  for (const body of [{ target, ojtPartnerId: hotel.id }, { target, supervisorId: dosen.id }, { target, ojtPartnerId: 'Hotel A', supervisorId: dosen.id }]) {
    expect((await start(body)).status).toBe(422)
  }
  expect(await profile(a.profileId)).toMatchObject({ status: 'in_house', ojtPartnerId: null })
  expect(await magangOf(a.profileId)).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.started'))).toEqual([])
})

// Ruling R7: a day before the current status began is one student's problem, never the whole batch's
test('Mulai magang dated before the current status began skips and names that student with the date, and starts the rest', async () => {
  const { hotel, dosen } = await setup()
  const early = await makeStudent({ nim: '26FBS1001', ...fbs, name: 'Ayu', statusSince: '2026-10-05' })
  const fine = await makeStudent({ nim: '26FBS1002', ...fbs, statusSince: '2026-09-01' })
  const res = await start({ target: { ids: [early.profileId, fine.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-10-01' })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [fine.profileId], skipped: [skip(early, '26FBS1001', 'PERIOD_DATE', 'Statusnya In house sejak 5 Okt 2026. Pilih tanggal Mulai pada atau setelahnya.', 'Ayu')] })
  expect(await magangOf(early.profileId)).toEqual([])
  expect(await profile(early.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-05' })
  expect(await profile(fine.profileId)).toMatchObject({ status: 'training', statusSince: '2026-10-01' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.started'))).toMatchObject([{ entityId: fine.profileId }])
})

// In house from 1 Aug, then Mulai magang on 1 Sep, as the app records it, so Urungkan mulai magang has a period to return to
const training = async (nim = '26FBS1001', name?: string) => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim, name, ...fbs, statusSince: '2026-08-01' })
  await db.transaction((tx) => addStep(tx, s.profileId, { status: 'training', startedOn: '2026-09-01', magang: { supervisorId: dosen.id, partnerId: hotel.id } }))
  return s
}
const patch = async (id: string, json: unknown) => call(app, 'PATCH', `/api/students/${id}`, { cookie: await cookieFor(app), json })
const post = async (path: string, json?: unknown, cookie?: string) => call(app, 'POST', path, { cookie: cookie ?? (await cookieFor(app)), json })
const back = (ids: string[], on?: string) => post('/api/magang/return', { target: { ids }, ...(on && { on }) })
// A second magang after a Kembali, made directly: Mulai refuses it since 2026-11-19 (owner), but an entry from before may hold one
const restart = (id: string, m: { partnerId: string; supervisorId: string }, startedOn: string) => db.transaction((tx) => addStep(tx, id, { status: 'training', startedOn, magang: m }))
const places = (id: string) => q(sql`select t.name, pl.started_on from magang_places pl join magang m on m.id = pl.magang_id join partners t on t.id = pl.partner_id where m.student_profile_id = ${id} order by m.created_at, pl.started_on nulls first`)

test('PATCH status training answers USE_MULAI_MAGANG', async () => {
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  const res = await patch(s.profileId, { status: 'training' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'USE_MULAI_MAGANG', message: 'Status Magang dimulai dengan Mulai magang, di halaman Magang atau bagian Magang mahasiswa.' })
  expect((await profile(s.profileId)).status).toBe('in_house')
})

test('PATCH from training to in_house answers USE_KEMBALI_MAGANG', async () => {
  const s = await training()
  const res = await patch(s.profileId, { status: 'in_house' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'USE_KEMBALI_MAGANG', message: 'Mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang, di halaman Magang atau bagian Magang mahasiswa.' })
  expect((await profile(s.profileId)).status).toBe('training')
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBeNull()
})

test('Lanjut program from Training asks for Kembali dari tempat magang first', async () => {
  const s = await training()
  const res = await post(`/api/students/${s.profileId}/continue`, await lanjutBody({ level: 'd2' }))
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'TRAINING_IN_PROGRESS', message: 'Catat Kembali dari tempat magang dulu, lalu lanjutkan program.' }])
})

test('PATCH from training to cuti ends the magang as berhenti on the status day', async () => {
  const s = await training()
  expect((await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-05', ended_as: 'berhenti' }])
  // The profile keeps its last Tempat magang and dosen pembimbing, read from the latest magang
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-05' })
  expect((await profile(s.profileId)).ojtPartnerId).not.toBeNull()
  // A status day before Mulai would end the magang before it began; the answer names the place and its day
  const t = await training('26FBS1002')
  const early = await patch(t.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-08-31' })
  expect([early.status, (await early.json()).error]).toEqual([400, { code: 'BEFORE_MAGANG_START', message: 'Tempat magangnya sekarang, Hotel A, mulai 1 Sep 2026. Pilih tanggal pada atau setelahnya.' }])
  expect((await profile(t.profileId)).status).toBe('training')
})

test('bulk-status skips Training students when moving to In house, and refuses Training as a target', async () => {
  const s = await training()
  const away = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'cuti' })
  const cookie = await cookieFor(app)
  const bulk = (json: unknown, path = '') => call(app, 'POST', `/api/students/bulk-status${path}`, { cookie, json })
  const target = { ids: [s.profileId, away.profileId] }
  // The count before the action matches what it does
  expect(await (await bulk({ target, status: 'in_house' }, '/preview')).json()).toMatchObject({ total: 2, changing: 1 })
  expect(await (await bulk({ target, status: 'in_house' })).json()).toEqual({
    changed: 1, changedIds: [away.profileId], skipped: [skip(s, '26FBS1001', 'SEDANG_MAGANG', expect.stringContaining('Kembali dari tempat magang'))],
  })
  expect((await profile(s.profileId)).status).toBe('training')
  expect((await profile(away.profileId)).status).toBe('in_house')
  const toTraining = await bulk({ target, status: 'training' })
  expect([toTraining.status, (await toTraining.json()).error.code]).toEqual([400, 'USE_MULAI_MAGANG'])
  // Keluar ends the magang as berhenti, like the form
  expect(await (await bulk({ target: { ids: [s.profileId] }, status: 'keluar', reason: 'Pindah kampus', since: '2026-10-10' })).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-10', ended_as: 'berhenti' }])
})

test('bulk-status dated before a current place began skips and names every such student, and changes the rest', async () => {
  const { hotel, dosen } = await setup()
  const early = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const fine = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const moved = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  await post('/api/magang/move', { target: { ids: [moved.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-09-20' })
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie: await cookieFor(app), json: { target: { ids: [moved.profileId, fine.profileId, early.profileId] }, status: 'cuti', reason: 'Sakit', since: '2026-09-15' } })
  const body = await res.json()
  expect([body.changed, body.changedIds]).toEqual([1, [fine.profileId]])
  expect(body.skipped.map((k: { nim: string; reason: string; message: string }) => [k.nim, k.reason, k.message]).sort()).toEqual([
    // The place is named with its day (copy rule: the date and the place)
    ['26FBS1001', 'BEFORE_MAGANG_START', 'Tempat magangnya sekarang, Hotel A, mulai 1 Okt 2026. Pilih tanggal pada atau setelahnya.'],
    ['26FBS1003', 'BEFORE_MAGANG_START', 'Tempat magangnya sekarang, Hotel B, mulai 20 Sep 2026. Pilih tanggal pada atau setelahnya.'],
  ])
  for (const s of [early, moved]) expect((await profile(s.profileId)).status).toBe('training')
  expect(await magangOf(fine.profileId)).toMatchObject([{ ended_as: 'berhenti', ended_on: '2026-09-15' }])
})

test('magang facet ignores Lulus and Naik program entries', async () => {
  const { hotel, dosen } = await setup()
  const fresh = await makeStudent({ nim: '26FBS1001', ...fbs })
  const out = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const returned = await makeStudent({ nim: '26FBS1003', ...fbs, statusSince: '2026-11-01' })
  await insertMagang(db, { profileId: returned.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-09-01', endedOn: '2026-11-01', endedAs: 'kembali' })
  // A graduate's magang is done, and a Naik program entry is history: neither is in any Magang list. Each student's
  // current D2 entry is, as a fresh In house.
  const lulus = await makeStudent({ nim: '25FBS1001', ...fbs, status: 'lulus', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'kembali' })
  const afterLulus = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: lulus.userId })
  const naik = await makeStudent({ nim: '25FBS1002', ...fbs, status: 'naik_program' })
  const afterNaik = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd2', userId: naik.userId })
  const cookie = await cookieFor(app)
  const list = async (query: string) => (await studentView(app, query, cookie)) as { items: { id: string }[]; facets: { magang: unknown } }
  const ids = async (query: string) => (await list(query)).items.map((s) => s.id)

  const belum = [afterLulus.profileId, afterNaik.profileId, fresh.profileId]
  expect(await ids('magang=belum')).toEqual(belum)
  expect(await ids('magang=belum&status=in_house&status=lulus&status=naik_program')).toEqual(belum)
  expect(await ids('magang=sedang')).toEqual([out.profileId])
  // Back from the tempat magang (kembali): waiting for the laporan
  expect(await ids('magang=menunggu_laporan')).toEqual([returned.profileId])
  expect((await list('')).facets.magang).toEqual([{ value: 'belum', count: 3 }, { value: 'sedang', count: 1 }, { value: 'menunggu_laporan', count: 1 }, { value: 'tugas_akhir', count: 0 }, { value: 'menunggu_lunas', count: 0 }])
  expect(((await list('magang=menunggu_laporan')).items[0] as unknown as { magang: unknown }).magang).toEqual({ state: 'menunggu_laporan', startedOn: '2026-09-01', endedOn: '2026-11-01', endedAs: 'kembali', placeSince: '2026-09-01', laporan: null, ujianLaporan: { average: null, done: 0 }, tugasAkhir: null, laporanLock: null })

  // Mulai sorts the longest first; Kembali sorts with the unknown last, both ways
  const both = 'magang=sedang&magang=menunggu_laporan'
  expect(await ids(`${both}&sort=magangStartedOn`)).toEqual([returned.profileId, out.profileId])
  expect(await ids(`${both}&sort=magangStartedOn&dir=desc`)).toEqual([out.profileId, returned.profileId])
  expect(await ids(`${both}&sort=magangEndedOn`)).toEqual([returned.profileId, out.profileId])
  expect(await ids(`${both}&sort=magangEndedOn&dir=desc`)).toEqual([returned.profileId, out.profileId])
})

test('history lists magang newest first with dated places', async () => {
  const a = await makePartner('Hotel A')
  const b = await makePartner('Hotel B')
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: b.id, supervisorId: dosen.id })
  // An earlier magang that ended when the student went Cuti, made before the running one
  const running = firstRow(await db.select({ id: magangPlaces.magangId }).from(magangPlaces))
  const earlier = await insertMagang(db, { profileId: s.profileId, supervisorId: dosen.id, partnerId: a.id, startedOn: '2026-03-01', endedOn: '2026-04-01', endedAs: 'berhenti' })
  await ownerDb.execute(sql`update magang set created_at = created_at - interval '1 day' where id = ${earlier}`)
  // The running one moved to Hotel A on 1 November (Pindah tempat comes later; written here directly)
  await db.insert(magangPlaces).values({ magangId: running.id, partnerId: a.id, startedOn: '2026-11-01' })

  const res = await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie: await cookieFor(app) })
  expect(res.status).toBe(200)
  const h = await res.json()
  // The running magang's newest step is the move
  expect(h.magangUndo).toBe('pindah')
  const sari = { id: dosen.id, name: 'Bu Sari' }
  expect(h.magang).toEqual([
    {
      id: running.id, endedAs: null, startedOn: '2026-10-01', endedOn: null, supervisor: sari,
      places: [
        { id: expect.any(String), partner: { id: b.id, name: 'Hotel B' }, from: '2026-10-01', to: '2026-11-01', movedBy: null },
        { id: expect.any(String), partner: { id: a.id, name: 'Hotel A' }, from: '2026-11-01', to: null, movedBy: null },
      ],
    },
    { id: earlier, endedAs: 'berhenti', startedOn: '2026-03-01', endedOn: '2026-04-01', supervisor: sari, places: [{ id: expect.any(String), partner: { id: a.id, name: 'Hotel A' }, from: '2026-03-01', to: '2026-04-01', movedBy: null }] },
  ])
})

test('the student summary reads Tempat magang and dosen pembimbing from the latest magang, with no copy on the profile', async () => {
  expect(await q(sql`select column_name from information_schema.columns where table_name = 'student_profiles' and column_name in ('ojt_partner_id', 'supervisor_id')`)).toEqual([])
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id }
  const moved = await makeStudent({ nim: '26FBS1001', ...placed })
  const returned = await makeStudent({ nim: '26FBS1002', ...placed })
  const b = await makePartner('Hotel B')
  expect((await post('/api/magang/move', { target: { ids: [moved.profileId, returned.profileId] }, ojtPartnerId: b.id, on: '2026-10-01' })).status).toBe(200)
  expect((await back([returned.profileId], '2026-10-20')).status).toBe(200)
  const summary = async (id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()
  const atB = { ojtPartner: { id: b.id, name: 'Hotel B' }, supervisor: { id: dosen.id, name: 'Bu Sari' } }
  expect(await summary(moved.profileId)).toMatchObject({ status: 'training', ...atB })
  // Back from the tempat magang: the last place stays on the summary
  expect(await summary(returned.profileId)).toMatchObject({ status: 'in_house', ...atB, magang: { endedAs: 'kembali' } })
})

// Drizzle once wrote an inline subquery's columns without their table, and every value came back null: the view is joined by name
test('the latest-magang columns read right through the view', async () => {
  const s = await training()
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })
  await back([s.profileId], '2026-10-20')
  const cols = { startedOn: latestMagang.startedOn, endedOn: latestMagang.endedOn, state: magangStateSql, placeSince: latestMagang.placeSince }
  expect(await db.select(cols).from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, s.profileId)))
    .toEqual([{ startedOn: '2026-09-01', endedOn: '2026-10-20', state: 'menunggu_laporan', placeSince: '2026-10-01' }])
})

test('Kembali dari tempat magang ends the magang as kembali and adds an In house period that day', async () => {
  const s = await training()
  const before = await q(sql`select count(*)::int as n from enrollments where student_profile_id = ${s.profileId}`)
  const res = await back([s.profileId], '2026-10-20')
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-20', ended_as: 'kembali' }])
  // The new period is the one the magang's end began: tied to it, so Perbaiki moves both
  const [magangId] = await magangIds(s.profileId)
  expect(await periodRows(s.profileId)).toEqual([
    { seq: 1, status: 'in_house', started_on: '2026-08-01', magang_id: null },
    { seq: 2, status: 'training', started_on: '2026-09-01', magang_id: magangId },
    { seq: 3, status: 'in_house', started_on: '2026-10-20', magang_id: magangId },
  ])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  // Kelas and classes stay as they are
  expect(await q(sql`select count(*)::int as n from enrollments where student_profile_id = ${s.profileId}`)).toEqual(before)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.returned'))).toMatchObject([{ entityType: 'student', entityId: s.profileId }])
  const summary = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(summary.magang).toMatchObject({ state: 'menunggu_laporan', endedOn: '2026-10-20', endedAs: 'kembali' })
  // The old route is gone: only PATCH /api/magang/{id} matches that path now
  expect((await post('/api/magang/finish', { target: { ids: [s.profileId] } })).status).toBe(405)
})

test('the latest magang decides the list: an earlier kembali and a later berhenti is Belum magang', async () => {
  const b = await makePartner('Hotel B')
  const cookie = await cookieFor(app)
  const ids = async (query: string) => ((await (await call(app, 'GET', `/api/students?${query}`, { cookie })).json()) as { items: { id: string }[] }).items.map((x) => x.id)
  const s = await training()
  const dosen = (await profile(s.profileId)).supervisorId!
  await back([s.profileId], '2026-09-20')
  await restart(s.profileId, { partnerId: b.id, supervisorId: dosen }, '2026-10-01')
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-10' })
  await patch(s.profileId, { status: 'in_house', statusSince: '2026-10-20' })
  expect(await ids('magang=belum')).toEqual([s.profileId])
  expect(await ids('magang=menunggu_laporan')).toEqual([])
  // The other way round: an earlier berhenti and a later kembali is Menunggu laporan
  const t = await training('26FBS1002')
  await patch(t.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-09-10' })
  await patch(t.profileId, { status: 'in_house', statusSince: '2026-09-15' })
  await start({ target: { ids: [t.profileId] }, ojtPartnerId: b.id, supervisorId: dosen, since: '2026-09-20' })
  await back([t.profileId], '2026-10-01')
  expect(await ids('magang=menunggu_laporan')).toEqual([t.profileId])
  expect(await ids('magang=belum')).toEqual([s.profileId])
})

test('Mulai magang refuses a student back from magang, waiting for the laporan or for lunas (owner, 2026-11-19)', async () => {
  const s = await training('26FBS1001', 'Ayu')
  const t = await training('26FBS1002')
  const { supervisorId } = await profile(s.profileId)
  const b = await makePartner('Hotel B')
  await back([s.profileId, t.profileId], '2026-10-20')
  // t's laporan is in: Menunggu lunas
  await q(sql`update magang set laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-21', laporan_received_at = '2026-10-21T03:00:00Z' where student_profile_id = ${t.profileId}`)
  const body = await (await start({ target: { ids: [s.profileId, t.profileId] }, ojtPartnerId: b.id, supervisorId, since: '2026-10-25' })).json()
  expect([body.changed, body.skipped.length]).toEqual([0, 2])
  expect(body.skipped).toEqual(expect.arrayContaining([
    skip(s, '26FBS1001', 'SUDAH_KEMBALI', 'Sudah kembali dari tempat magang dan menunggu laporan akhir: unggah laporannya. Bila ia pindah ke tempat lain, bukan kembali, pakai Urungkan kembali lalu Pindah tempat.', 'Ayu'),
    skip(t, '26FBS1002', 'SUDAH_KEMBALI', 'Laporan akhirnya sudah diterima: isi nilainya, lalu luluskan.'),
  ]))
  expect(await magangIds(s.profileId)).toHaveLength(1)
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  // After a Berhenti and a return to In house the same day, Mulai can't be before the day it ended
  const u = await training('26FBS1003')
  await patch(u.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  await patch(u.profileId, { status: 'in_house', statusSince: '2026-10-05' })
  expect((await (await start({ target: { ids: [u.profileId] }, ojtPartnerId: b.id, supervisorId, since: '2026-10-01' })).json()).skipped)
    .toEqual([skip(u, '26FBS1003', 'BEFORE_PREVIOUS_MAGANG', 'Magang sebelumnya berakhir 5 Okt 2026. Pilih tanggal Mulai pada atau setelahnya.')])
  // From that day: a second magang, Training again
  expect(await (await start({ target: { ids: [u.profileId] }, ojtPartnerId: b.id, supervisorId, since: '2026-10-05' })).json()).toEqual({ changed: 1, changedIds: [u.profileId], skipped: [] })
  expect(await magangOf(u.profileId)).toMatchObject([{ ended_as: 'berhenti', ended_on: '2026-10-05' }, { started_on: '2026-10-05', ended_as: null }])
  // A later return to In house binds instead
  const v = await training('26FBS1004')
  await patch(v.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  await patch(v.profileId, { status: 'in_house', statusSince: '2026-10-25' })
  expect((await (await start({ target: { ids: [v.profileId] }, ojtPartnerId: b.id, supervisorId, since: '2026-10-10' })).json()).skipped)
    .toEqual([skip(v, '26FBS1004', 'PERIOD_DATE', 'Statusnya In house sejak 25 Okt 2026. Pilih tanggal Mulai pada atau setelahnya.')])
})

// Review Focus 1: steps on one day keep their order (seq), and Urungkan always takes the newest
test('Mulai and Kembali on the same day keep their order and Urungkan kembali reopens it', async () => {
  const { hotel, dosen } = await setup()
  const b = await makePartner('Hotel B')
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-10-01' })
  const target = { ids: [s.profileId] }
  expect((await (await start({ target, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-10-05' })).json()).changed).toBe(1)
  expect((await (await back([s.profileId], '2026-10-05')).json()).changed).toBe(1)
  await restart(s.profileId, { partnerId: b.id, supervisorId: dosen.id }, '2026-10-05')
  const [first, second] = await magangIds(s.profileId)
  expect(await periodRows(s.profileId)).toEqual([
    { seq: 1, status: 'in_house', started_on: '2026-10-01', magang_id: null },
    { seq: 2, status: 'training', started_on: '2026-10-05', magang_id: first },
    { seq: 3, status: 'in_house', started_on: '2026-10-05', magang_id: first },
    { seq: 4, status: 'training', started_on: '2026-10-05', magang_id: second },
  ])
  expect((await history(s.profileId)).magangUndo).toBe('mulai')
  expect((await (await undo([s.profileId], 'mulai')).json()).changed).toBe(1)
  expect(await magangIds(s.profileId)).toEqual([first])
  expect((await history(s.profileId)).magangUndo).toBe('kembali')
  expect(await (await undo([s.profileId], 'kembali')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toEqual([{ started_on: '2026-10-05', ended_on: null, ended_as: null, supervisor_id: dosen.id }])
  expect(await periodRows(s.profileId)).toEqual([
    { seq: 1, status: 'in_house', started_on: '2026-10-01', magang_id: null },
    { seq: 2, status: 'training', started_on: '2026-10-05', magang_id: first },
  ])
  expect((await history(s.profileId)).magangUndo).toBe('mulai')
  expect((await (await undo([s.profileId], 'mulai')).json()).changed).toBe(1)
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-01', ojtPartnerId: null })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('the summary says how the latest magang ended and when its current place began', async () => {
  const s = await training()
  const summary = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()).magang
  // The first place begins on Mulai
  expect(await summary()).toMatchObject({ endedAs: null, startedOn: '2026-09-01', placeSince: '2026-09-01' })
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })
  expect(await summary()).toMatchObject({ endedAs: null, startedOn: '2026-09-01', placeSince: '2026-10-01' })
  expect((await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })).status).toBe(200)
  expect(await summary()).toMatchObject({ state: null, endedAs: 'berhenti', endedOn: '2026-10-05' })
})

test('Kembali without a day ends today', async () => {
  const s = await training()
  expect((await back([s.profileId])).status).toBe(200)
  expect(defined((await magangOf(s.profileId))[0]).ended_on).toBe(witaDate(new Date()))
})

test('Kembali, Pindah and Ganti dosen pembimbing skip and name students not in magang', async () => {
  const t = await training()
  const inHouse = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi' })
  const hotelB = await makePartner('Hotel B')
  const dosen = await makeDosen({ name: 'Pak Budi' })
  const target = { ids: [t.profileId, inHouse.profileId] }
  const gone = skip(inHouse, '26FBS1002', 'TIDAK_SEDANG_MAGANG', 'Tidak sedang magang (statusnya In house). Pilih mahasiswa dari daftar Sedang magang.', 'Budi')
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: hotelB.id, on: '2026-10-01' })).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  expect(await (await post('/api/magang/supervisor', { target, supervisorId: dosen.id })).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  expect(await (await back(target.ids)).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  // Kembali again: now both are In house
  expect(await (await back(target.ids)).json()).toEqual({ changed: 0, changedIds: [], skipped: expect.arrayContaining([skip(t, '26FBS1001', 'TIDAK_SEDANG_MAGANG'), gone]) })
  expect(await magangOf(inHouse.profileId)).toEqual([])
})

test('Kembali refuses a day before the current place began, naming the place and its day, and accepts the day it began', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  const early = skip(s, '26FBS1001', 'TANGGAL_KEMBALI', 'Mulai di Hotel A 1 Sep 2026. Pilih tanggal kembali pada atau setelahnya.')
  expect(await (await back([s.profileId], '2026-08-31')).json()).toEqual({ changed: 0, changedIds: [], skipped: [early] })
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  expect(await (await back([s.profileId], '2026-09-15')).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'TANGGAL_KEMBALI', 'Mulai di Hotel B 10 Okt 2026. Pilih tanggal kembali pada atau setelahnya.')] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training' })
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBeNull()
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.returned'))).toEqual([])
  expect(await (await back([s.profileId], '2026-10-10')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect((await magangOf(s.profileId))[0]).toMatchObject({ ended_on: '2026-10-10', ended_as: 'kembali' })
})

test('move adds a dated place, keeps Training and its sejak, and the new place is the current one', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  const res = await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', started_on: '2026-09-01' }, { name: 'Hotel B', started_on: '2026-10-10' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: b.id })
  expect((await magangOf(s.profileId))[0]).toMatchObject({ started_on: '2026-09-01', ended_as: null })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.moved'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  // A second move, under the same dosen pembimbing
  const { supervisorId } = await profile(s.profileId)
  const a = defined((await q(sql`select id from partners where name = 'Hotel A'`))[0]).id as string
  expect(await (await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: a, on: '2026-10-20' })).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await profile(s.profileId)).toMatchObject({ ojtPartnerId: a, supervisorId })
})

test('move refuses a date not after the current place, naming the place and its day', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  const c = await makePartner('Hotel C')
  const target = { ids: [s.profileId] }
  const early = (place: string, day: string) => skip(s, '26FBS1001', 'TANGGAL_PINDAH', `Mulai di ${place} ${day}. Pilih tanggal pindah setelahnya.`)
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-09-01' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early('Hotel A', '1 Sep 2026')] })
  await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10' })
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-10' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early('Hotel B', '10 Okt 2026')] })
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-09' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early('Hotel B', '10 Okt 2026')] })
  expect(await places(s.profileId)).toHaveLength(2)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.moved'))).toHaveLength(1)
})

test('move skips the same Tempat magang, and refuses an unknown one and a dosen pembimbing sent with it', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const target = { ids: [s.profileId] }
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: hotel.id, on: '2026-10-10' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'TEMPAT_SAMA', 'Sudah di Hotel A. Pilih tempat magang lain.')] })
  const unknown = await post('/api/magang/move', { target, ojtPartnerId: crypto.randomUUID() })
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  const b = await makePartner('Hotel B')
  // A new dosen is Ganti dosen pembimbing, never part of a move, so Urungkan pindah undoes one step
  const withDosen = await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10', supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })
  expect([withDosen.status, (await withDosen.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  expect(await places(s.profileId)).toHaveLength(1)
  expect(defined((await magangOf(s.profileId))[0]).supervisor_id).toBe(dosen.id)
})

test('only Staf Akademik moves the tempat magang; the history names no one for a move (owner, 2026-12-04)', async () => {
  const { hotel, dosen: me } = await setup()
  const b = await makePartner('Hotel B')
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: me.id })
  const cookie = await loginAs(app, me)
  // The dosen's own Pindah tempat is gone, and the staff route refuses them
  expect((await post('/api/me/supervised-students/move', { ids: [mine.profileId], ojtPartnerId: b.id }, cookie)).status).toBe(404)
  expect((await post('/api/magang/move', { target: { ids: [mine.profileId] }, ojtPartnerId: b.id }, cookie)).status).toBe(403)
  expect(await profile(mine.profileId)).toMatchObject({ ojtPartnerId: hotel.id })
  expect((await post('/api/magang/move', { target: { ids: [mine.profileId] }, ojtPartnerId: b.id, on: '2026-10-12' })).status).toBe(200)
  const hist = await (await call(app, 'GET', `/api/students/${mine.profileId}/history`, { cookie: await cookieFor(app) })).json()
  expect(hist.magang[0].places.map((p: { movedBy: unknown }) => p.movedBy)).toEqual([null, null])
  // The list the dosen reads carries Mulai and the day of the move
  const list = await (await call(app, 'GET', '/api/me/supervised-students', { cookie })).json()
  expect(list.items).toMatchObject([{ id: mine.profileId, startedOn: '2026-09-01', placeSince: '2026-10-12' }])
})

test('the dosen sees the phone only of their own running magang students', async () => {
  const { hotel, dosen: me } = await setup()
  const other = await makeDosen({ name: 'Pak Lain' })
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id }
  const mine = await makeStudent({ nim: '26FBS1001', name: 'Ayu', ...placed, supervisorId: me.id })
  await db.update(users).set({ phone: '081311112222' }).where(eq(users.id, mine.userId))
  await makeStudent({ nim: '26FBS1002', name: 'Rahasia', ...placed, supervisorId: other.id })
  const returned = await makeStudent({ nim: '26FBS1003', name: 'Sudah kembali', ...placed, supervisorId: me.id })
  await back([returned.profileId], '2026-10-20')
  const list = await (await call(app, 'GET', '/api/me/supervised-students', { cookie: await loginAs(app, me) })).json()
  // Only the running magang under this dosen, each with its place (never missing) and the student's No HP
  expect(list).toEqual({ items: [{ id: mine.profileId, nim: '26FBS1001', name: 'Ayu', jurusan: { code: 'FBS', name: expect.any(String) }, ojtPartner: { id: hotel.id, name: 'Hotel A' }, startedOn: '2026-09-01', placeSince: '2026-09-01', phone: '081311112222' }] })
})

test('changeSupervisor updates the running magang in place', async () => {
  const s = await training()
  const budi = await makeDosen({ name: 'Pak Budi' })
  const res = await post('/api/magang/supervisor', { target: { ids: [s.profileId] }, supervisorId: budi.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toHaveLength(1)
  expect(defined((await magangOf(s.profileId))[0]).supervisor_id).toBe(budi.id)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', supervisorId: budi.id })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.supervisor_changed'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  const off = await post('/api/magang/supervisor', { target: { ids: [s.profileId] }, supervisorId: (await makeDosen({ isActive: false })).id })
  expect([off.status, (await off.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
})

test('Ganti dosen pembimbing to the current dosen changes nothing: not counted, not skipped, not audited', async () => {
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id }
  const same = await makeStudent({ nim: '26FBS1001', ...placed, supervisorId: dosen.id })
  const other = await makeStudent({ nim: '26FBS1002', ...placed, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })
  const stamp = async () => defined((await q(sql`select updated_at from magang where student_profile_id = ${same.profileId}`))[0]).updated_at
  const before = await stamp()
  const res = await post('/api/magang/supervisor', { target: { ids: [same.profileId, other.profileId] }, supervisorId: dosen.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [other.profileId], skipped: [] })
  expect(await stamp()).toEqual(before)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.supervisor_changed'))).toMatchObject([{ entityId: other.profileId }])
  expect(await q(sql`select count(*)::int as n from magang where supervisor_id = ${dosen.id}`)).toEqual([{ n: 2 }])
})

test('Cuti dated before the current place began is refused like before Mulai', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  const res = await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-09-15' })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'BEFORE_MAGANG_START', message: 'Tempat magangnya sekarang, Hotel B, mulai 10 Okt 2026. Pilih tanggal pada atau setelahnya.' }])
  expect((await profile(s.profileId)).status).toBe('training')
})

// Urungkan the last magang step (spec §5.2) and Perbaiki
const undo = (ids: string[], step: string, supervisorId?: string) => post('/api/magang/undo', { ids, step, ...(supervisorId && { supervisorId }) })
const fix = async (placeId: string, json: unknown) => call(app, 'PATCH', `/api/magang/places/${placeId}`, { cookie: await cookieFor(app), json })
const fixMagang = async (magangId: string, json: unknown) => call(app, 'PATCH', `/api/magang/${magangId}`, { cookie: await cookieFor(app), json })
const placeIds = async (id: string) => (await q(sql`select pl.id from magang_places pl join magang m on m.id = pl.magang_id where m.student_profile_id = ${id} order by m.created_at, pl.started_on nulls first`)).map((r) => r.id as string)
const undone = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.undone'))
const fixed = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.fixed'))
const history = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}/history`, { cookie: await cookieFor(app) })).json()) as { magangUndo: string | null }
const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]
const brokenRule = async (name: string) => {
  const rule = RULES.filter((r) => r.name === name)
  expect(rule).toHaveLength(1)
  return defined((await checkData(ownerDb, rule))[0]).status
}

test('undo mulai deletes the magang and restores In house with its earlier sejak', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-11-01' })
  const res = await undo([s.profileId], 'mulai')
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toEqual([])
  expect(await q(sql`select count(*)::int as n from magang_places`)).toEqual([{ n: 0 }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-08-01', ojtPartnerId: null, supervisorId: null })
  const [log] = await undone()
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId, after: expect.objectContaining({ step: 'mulai' }) })
  expect((await history(s.profileId)).magangUndo).toBeNull()
})

test('undo mulai of a second magang leaves the first as the latest, its place and dosen pembimbing included', async () => {
  const s = await training()
  const { ojtPartnerId: hotelA, supervisorId: sari } = await profile(s.profileId)
  await back([s.profileId], '2026-10-01')
  const b = await makePartner('Hotel B')
  await restart(s.profileId, { partnerId: b.id, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id }, '2026-10-15')
  expect(await (await undo([s.profileId], 'mulai')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-01', ended_as: 'kembali' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-01', ojtPartnerId: hotelA, supervisorId: sari })
  // Back in Menunggu laporan, and the step to undo now is the Kembali
  expect((await history(s.profileId)).magangUndo).toBe('kembali')
})

test('Urungkan mulai on an imported magang is skipped with MAGANG_DARI_IMPOR', async () => {
  const hotel = await makePartner('Hotel A')
  await makeDosen({ name: 'Bu Sari' })
  const cookie = await cookieFor(app)
  // A Training row of the Excel import, with no Mulai magang: its first place's day is unknown
  const cells: Record<string, string | number> = { nim: '26FBS1001', name: 'Ayu', gender: 'Perempuan', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'D1', jurusan: 'FBS', status: 'Training', phone: '081234567890', ojtPartner: 'Hotel A', supervisor: 'Bu Sari' }
  const file = await sheetFile([STUDENT_COLUMNS.map((c) => c.header), STUDENT_COLUMNS.map((c) => cells[c.key] ?? '')])
  expect(await (await upload(app, '/api/students/import', { cookie, file })).json()).toMatchObject({ imported: 1 })
  const { id } = firstRow(await q(sql`select p.id from student_profiles p join students s on s.id = p.student_id where s.nim = '26FBS1001'`) as { id: string }[])
  const s = { profileId: id }
  expect(await q(sql`select m.from_import, pl.started_on, pl.partner_id from magang m join magang_places pl on pl.magang_id = m.id where m.student_profile_id = ${id}`)).toEqual([{ from_import: true, started_on: null, partner_id: hotel.id }])
  expect((await history(id)).magangUndo).toBeNull()
  const dariImpor = skip(s, '26FBS1001', 'MAGANG_DARI_IMPOR', 'Magang ini dari impor; perbaiki lewat Perbaiki.', 'Ayu')
  expect(await (await undo([id], 'mulai')).json()).toEqual({ changed: 0, changedIds: [], skipped: [dariImpor] })
  expect(await magangIds(id)).toHaveLength(1)
  // Perbaiki fills the unknown Mulai, and the Training period's day with it
  const first = firstRow(await placeIds(id))
  expect((await fix(first, { startedOn: '2026-08-01' })).status).toBe(204)
  expect(await profile(id)).toMatchObject({ status: 'training', statusSince: '2026-08-01' })
  // Still never deleted by Urungkan
  expect(await (await undo([id], 'mulai')).json()).toEqual({ changed: 0, changedIds: [], skipped: [dariImpor] })
  expect(await undone()).toEqual([])
  // Moved since: the move is the latest step, so Urungkan mulai finds the step changed (the stale step is checked first)
  expect((await (await post('/api/magang/move', { target: { ids: [id] }, ojtPartnerId: (await makePartner('Hotel B')).id }, cookie)).json()).changed).toBe(1)
  expect(await (await undo([id], 'mulai')).json()).toEqual({ changed: 0, changedIds: [], skipped: [stale(s, '26FBS1001', 'Ayu')] })
})

test('undo pindah restores the previous place', async () => {
  const s = await training()
  const { ojtPartnerId: hotelA, supervisorId: sari } = await profile(s.profileId)
  const b = await makePartner('Hotel B')
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  expect((await history(s.profileId)).magangUndo).toBe('pindah')
  expect(await (await undo([s.profileId], 'pindah')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', started_on: '2026-09-01' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotelA, supervisorId: sari })
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBeNull()
  expect(await undone()).toMatchObject([{ entityId: s.profileId }])
  // The place it deleted, day included, is kept in the audit row: nothing else remembers it
  expect(defined((await undone())[0]).after).toEqual({ step: 'pindah', deletedPlace: { partnerId: b.id, startedOn: '2026-10-10' } })
  // One place left: its undo is Urungkan mulai magang
  expect((await history(s.profileId)).magangUndo).toBe('mulai')
})

test('undo kembali reopens the magang and returns to Training', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-20')
  expect(await (await undo([s.profileId], 'kembali')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: null, ended_as: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01' })
  expect(await undone()).toMatchObject([{ entityId: s.profileId, after: expect.objectContaining({ step: 'kembali' }) }])
})

test('undo kembali is no longer offered once another status followed it (ruling R13)', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-20')
  expect((await history(s.profileId)).magangUndo).toBe('kembali')
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-25' })
  await patch(s.profileId, { status: 'in_house', statusSince: '2026-11-01' })
  expect(await undoStepOf(db, s.profileId)).toBeNull()
  expect((await history(s.profileId)).magangUndo).toBeNull()
  expect(await (await undo([s.profileId], 'kembali')).json()).toEqual({ changed: 0, changedIds: [], skipped: [stale(s, '26FBS1001')] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-11-01' })
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBe('kembali')
  expect(await undone()).toEqual([])
})

test('undo skips a student whose reopened magang would be under a dosen no longer active, naming the dosen, and undoes the rest', async () => {
  // Each student has a dosen pembimbing of their own here
  const s = await training()
  const fine = await training('26FBS1002')
  const away = await training('26FBS1003')
  await back([s.profileId, fine.profileId], '2026-10-20')
  await patch(away.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  for (const x of [s, away]) await db.update(users).set({ isActive: false, name: 'Bu Lama' }).where(eq(users.id, (await profile(x.profileId)).supervisorId!))
  const off = (x: { profileId: string }, nim: string) => skip(x, nim, 'PEMBIMBING_TIDAK_AKTIF', 'Dosen pembimbingnya, Bu Lama, sudah tidak aktif. Pilih dosen pembimbing pengganti, lalu urungkan lagi.')
  expect(await (await undo([s.profileId, fine.profileId], 'kembali')).json()).toEqual({ changed: 1, changedIds: [fine.profileId], skipped: [off(s, '26FBS1001')] })
  expect(await (await undo([away.profileId], 'berhenti')).json()).toEqual({ changed: 0, changedIds: [], skipped: [off(away, '26FBS1003')] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBe('kembali')
  expect(await profile(away.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-05' })
  expect(defined((await magangOf(away.profileId))[0]).ended_as).toBe('berhenti')
  expect(await profile(fine.profileId)).toMatchObject({ status: 'training' })
  expect(await undone()).toMatchObject([{ entityId: fine.profileId }])
})

test('Urungkan kembali under a switched-off dosen asks for a replacement and reopens under it', async () => {
  const s = await training()
  const fine = await training('26FBS1002')
  const sari = (await profile(s.profileId)).supervisorId!
  const own = (await profile(fine.profileId)).supervisorId!
  await back([s.profileId, fine.profileId], '2026-10-20')
  await db.update(users).set({ isActive: false }).where(eq(users.id, sari))
  // Without a replacement: skipped, naming the dosen
  expect(await (await undo([s.profileId], 'kembali')).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'PEMBIMBING_TIDAK_AKTIF', 'Dosen pembimbingnya, Bu Sari, sudah tidak aktif. Pilih dosen pembimbing pengganti, lalu urungkan lagi.')] })
  // A replacement that is not an active dosen is refused before anything changes
  const gone = await makeDosen({ name: 'Pak Lama', isActive: false })
  expect(await errorOf(await undo([s.profileId], 'kembali', gone.id))).toEqual([400, 'NOT_A_LECTURER'])
  // With one: the magang reopens under the new dosen, in the same step; a student whose dosen is still active keeps theirs
  const budi = await makeDosen({ name: 'Pak Budi' })
  expect(await (await undo([s.profileId, fine.profileId], 'kembali', budi.id)).json()).toEqual({ changed: 2, changedIds: [s.profileId, fine.profileId].sort(), skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: null, ended_as: null, supervisor_id: budi.id }])
  expect(await magangOf(fine.profileId)).toMatchObject([{ ended_as: null, supervisor_id: own }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', supervisorId: budi.id })
  // The audit row keeps both dosen
  const log = (await undone()).find((l) => l.entityId === s.profileId)!
  expect([(log.before as { supervisorId: string }).supervisorId, (log.after as { supervisorId: string }).supervisorId]).toEqual([sari, budi.id])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

// The three dosen penilai of the ujian laporan magang (spec 2026-12-05-nilai-tiga-dosen) when the pembimbing changes or a step is undone
const nilai = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, exam: 'ujian_laporan', ...json } })
// One aspect of each grader's row: the pembimbing's ketepatan, a penguji's materi
const graders = (magangId: string) => q(sql`select role, dosen_id, coalesce(score_ketepatan, score_materi) as score from exam_grades where magang_id = ${magangId} order by role`)
const dosenSama = 'Dosen ini sudah menjadi Penguji 1 ujian laporan magang. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.'
// SAK-84: on a magang still running Isi nilai waits for Kembali, so the skip names that step
const dosenSamaRunning = 'Dosen ini sudah menjadi Penguji 1 ujian laporan magang. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain. Pengujinya bisa diganti lewat Isi nilai setelah Kembali dari tempat magang dicatat.'

// Review Focus 4
test('a new dosen pembimbing on an ended magang is refused while the pembimbing\'s nilai is filled (NILAI_ADA), as the undos are; a penguji can\'t become the pembimbing', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-20')
  await q(sql`update magang set laporan_drive_id = 'drive-x', laporan_name = 'x.pdf', laporan_received_on = '2026-10-21', laporan_received_at = '2026-10-21T03:00:00Z' where student_profile_id = ${s.profileId}`)
  const m = firstRow(await magangIds(s.profileId))
  const penguji = await makeDosen({ name: 'Pak Uji' })
  expect((await nilai(s.profileId, { role: 'pembimbing', scores: aspects('pembimbing', 70) })).status).toBe(200)
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: penguji.id, scores: aspects('penguji_1', 80) })).status).toBe(200)
  // The penguji as pembimbing: refused, nothing changes
  const same = await fixMagang(m, { supervisorId: penguji.id })
  expect([same.status, (await same.json()).error]).toEqual([409, { code: 'DOSEN_SAMA', message: dosenSama }])
  // Another dosen while the pembimbing's nilai is there: refused, nothing is lost
  const budi = await makeDosen({ name: 'Pak Budi' })
  const filled = await fixMagang(m, { supervisorId: budi.id })
  expect([filled.status, (await filled.json()).error]).toEqual([409, { code: 'NILAI_ADA', message: 'Pembimbing sudah mengisi nilai. Kosongkan nilainya dulu, lalu ganti dosen pembimbingnya.' }])
  expect(await graders(m)).toMatchObject([{ role: 'pembimbing', score: '70.00' }, { role: 'penguji_1', score: '80.00' }])
  // Emptied first, the change goes through and the penguji's stay
  expect((await nilai(s.profileId, { role: 'pembimbing', scores: { format: null, bimbingan: null, ketepatan: null } })).status).toBe(200)
  expect((await fixMagang(m, { supervisorId: budi.id })).status).toBe(204)
  expect(await graders(m)).toEqual([{ role: 'penguji_1', dosen_id: penguji.id, score: '80.00' }])
})

test('dosen picked before Urungkan kembali stay on the magang: no penguji becomes its pembimbing, and Urungkan mulai deletes them; a part given blocks both undos', async () => {
  const s = await training()
  const t = await training('26FBS1002')
  await back([s.profileId], '2026-10-20')
  const m = firstRow(await magangIds(s.profileId))
  const penguji = await makeDosen({ name: 'Pak Uji' })
  expect((await nilai(s.profileId, { role: 'penguji_1', dosenId: penguji.id })).status).toBe(200)
  // A part on a magang with no laporan, which the app never leaves (written straight here): Urungkan kembali waits for it
  await q(sql`update exam_grades set score_materi = 70 where magang_id = ${m}`)
  expect(await (await undo([s.profileId], 'kembali')).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'NILAI_ADA', 'Nilai ujian laporan magangnya sudah diisi. Kosongkan nilainya dulu, lalu urungkan kembali.')] })
  await q(sql`update exam_grades set score_materi = null where magang_id = ${m}`)
  // Under a switched-off dosen pembimbing, the replacement can't be the penguji
  const sari = (await profile(s.profileId)).supervisorId!
  await db.update(users).set({ isActive: false }).where(eq(users.id, sari))
  expect(await (await undo([s.profileId], 'kembali', penguji.id)).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'DOSEN_SAMA', dosenSama)] })
  await db.update(users).set({ isActive: true }).where(eq(users.id, sari))
  // With picked dosen only, Urungkan kembali goes through and leaves them on the running magang
  expect((await (await undo([s.profileId], 'kembali')).json()).changed).toBe(1)
  expect(await graders(m)).toEqual([{ role: 'penguji_1', dosen_id: penguji.id, score: null }])
  // Ganti dosen pembimbing skips that student for the penguji and changes the rest
  expect(await (await post('/api/magang/supervisor', { target: { ids: [s.profileId, t.profileId] }, supervisorId: penguji.id })).json())
    .toEqual({ changed: 1, changedIds: [t.profileId], skipped: [skip(s, '26FBS1001', 'DOSEN_SAMA', dosenSamaRunning)] })
  expect((await profile(s.profileId)).supervisorId).toBe(sari)
  expect((await profile(t.profileId)).supervisorId).toBe(penguji.id)
  // Urungkan mulai waits for a part too, then deletes the magang with the dosen picked on it
  await q(sql`update exam_grades set score_materi = 60 where magang_id = ${m}`)
  expect(await (await undo([s.profileId], 'mulai')).json()).toEqual({ changed: 0, changedIds: [], skipped: [skip(s, '26FBS1001', 'NILAI_ADA', 'Nilai ujian laporan magangnya sudah diisi. Kosongkan nilainya dulu, lalu urungkan mulai magang.')] })
  await q(sql`update exam_grades set score_materi = null where magang_id = ${m}`)
  expect((await (await undo([s.profileId], 'mulai')).json()).changed).toBe(1)
  expect(await magangIds(s.profileId)).toEqual([])
  expect(await q(sql`select count(*)::int as n from exam_grades`)).toEqual([{ n: 0 }])
})

test('every bulk magang result names the ids it changed and each skipped student with a message', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  const off = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', status: 'cuti' })
  const target = { ids: [a.profileId, off.profileId] }
  const result = (reason: string) => ({ changed: 1, changedIds: [a.profileId], skipped: [skip(off, '26FBS1002', reason, expect.any(String), 'Budi')] })
  expect(await (await start({ target, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-09-01' })).json()).toEqual(result('BUKAN_IN_HOUSE'))
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await post('/api/magang/supervisor', { target, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await back(target.ids, '2026-10-20')).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await undo(target.ids, 'kembali')).json()).toEqual(result('LANGKAH_BERUBAH'))
})

test('undo berhenti reopens from Cuti', async () => {
  const s = await training()
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  expect((await history(s.profileId)).magangUndo).toBe('berhenti')
  expect(await (await undo([s.profileId], 'berhenti')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: null, ended_as: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', statusReason: null })
  // The reason is kept in the audit row, the one place it is left
  expect(await undone()).toMatchObject([{ entityId: s.profileId, before: expect.objectContaining({ status: 'cuti', statusReason: 'Sakit' }), after: expect.objectContaining({ step: 'berhenti' }) }])
  // From Keluar too, and the student can sign in again
  const k = await training('26FBS1002')
  await patch(k.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-05' })
  expect(await (await undo([k.profileId], 'berhenti')).json()).toEqual({ changed: 1, changedIds: [k.profileId], skipped: [] })
  expect(await profile(k.profileId)).toMatchObject({ status: 'training', statusReason: null })
  await loginAs(app, k)
})

// A student studies one program at a time: out of Keluar, back to Training, is refused while another program is studied
test('undo berhenti from Keluar skips and names the student whose other program is studying, and undoes the rest', async () => {
  const blocked = await training('26FBS1001')
  const free = await training('26FBS1002')
  for (const s of [blocked, free]) await patch(s.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-05' })
  // The same person started a D2 meanwhile
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', userId: blocked.userId })
  const res = await undo([blocked.profileId, free.profileId], 'berhenti')
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await res.json()).toEqual({
    changed: 1, changedIds: [free.profileId],
    skipped: [skip(blocked, '26FBS1001', 'ANOTHER_PROFILE_ACTIVE', 'Sudah punya data program lain yang In house, Magang atau Cuti, jadi tidak kembali berstatus Magang. Ubah status data itu dulu, lalu urungkan lagi.')],
  })
  expect(await profile(blocked.profileId)).toMatchObject({ status: 'keluar' })
  expect(await profile(free.profileId)).toMatchObject({ status: 'training' })
  expect(await magangOf(blocked.profileId)).toMatchObject([{ ended_as: 'berhenti' }])
})

test('undo skips a student whose last step differs with LANGKAH_BERUBAH and changes nothing for them', async () => {
  const s = await training()
  const fresh = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', statusSince: '2026-08-01' })
  // A Cuti after the magang stopped, then another status day: the Berhenti is no longer the last thing that happened
  const later = await training('26FBS1003')
  await patch(later.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  await patch(later.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-07' })
  const before = await Promise.all([s, fresh, later].map((x) => profile(x.profileId)))
  const res = await undo([s.profileId, fresh.profileId, later.profileId], 'kembali')
  // A status step since the magang one is named, with its day and what to do instead
  const keluarSince = skip(later, '26FBS1003', 'LANGKAH_BERUBAH', 'Statusnya Keluar sejak 7 Okt 2026, setelah langkah itu. Bila tanggal magangnya salah, ubah lewat Perbaiki di bagian Magang mahasiswa.')
  expect(await res.json()).toEqual({ changed: 0, changedIds: [], skipped: expect.arrayContaining([stale(s, '26FBS1001'), stale(fresh, '26FBS1002', 'Budi'), keluarSince]) })
  expect(await Promise.all([s, fresh, later].map((x) => profile(x.profileId)))).toEqual(before)
  expect(defined((await magangOf(s.profileId))[0]).ended_as).toBeNull()
  expect(await undone()).toEqual([])
  expect((await history(later.profileId)).magangUndo).toBeNull()
  // The right step for one, a stale one for the other: only the first changes
  expect(await (await undo([s.profileId, fresh.profileId], 'mulai')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [stale(fresh, '26FBS1002', 'Budi')] })
})

test('a stale Urungkan names its cause: Naik program, or a Cuti since the step', async () => {
  const naik = await training()
  expect((await back([naik.profileId], '2026-10-20')).status).toBe(200)
  expect((await post(`/api/students/${naik.profileId}/continue`, await lanjutBody({ level: 'd2' }))).status).toBe(201)
  const cuti = await training('26FBS1002', 'Budi')
  expect((await back([cuti.profileId], '2026-10-20')).status).toBe(200)
  expect((await patch(cuti.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-25' })).status).toBe(200)
  expect(await (await undo([naik.profileId, cuti.profileId], 'kembali')).json()).toEqual({ changed: 0, changedIds: [], skipped: expect.arrayContaining([
    skip(naik, '26FBS1001', 'LANGKAH_BERUBAH', 'Sudah Naik program, jadi langkah magangnya tidak diurungkan lagi. Urungkan lanjut program dulu bila langkah itu salah.'),
    skip(cuti, '26FBS1002', 'LANGKAH_BERUBAH', 'Statusnya Cuti sejak 25 Okt 2026, setelah langkah itu. Bila tanggal magangnya salah, ubah lewat Perbaiki di bagian Magang mahasiswa.', 'Budi'),
  ]) })
  expect(await undone()).toEqual([])
})

test('undo of a bulk Mulai returns every listed student to In house', async () => {
  const { hotel, dosen } = await setup()
  const all = [
    await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-07-01' }),
    await makeStudent({ nim: '26FBS1002', ...fbs, statusSince: '2026-08-01' }),
    await makeStudent({ nim: '26FBS1003', ...fbs }),
  ]
  const ids = all.map((s) => s.profileId)
  expect(await (await start({ target: { ids }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-11-01' })).json()).toEqual({ changed: 3, changedIds: [...ids].sort(), skipped: [] })
  // "Urungkan" on the toast sends the same students back
  expect(await (await undo(ids, 'mulai')).json()).toEqual({ changed: 3, changedIds: [...ids].sort(), skipped: [] })
  expect(await Promise.all(ids.map(async (id) => (({ status, statusSince, ojtPartnerId }) => ({ status, statusSince, ojtPartnerId }))(await profile(id))))).toEqual([
    { status: 'in_house', statusSince: '2026-07-01', ojtPartnerId: null },
    { status: 'in_house', statusSince: '2026-08-01', ojtPartnerId: null },
    { status: 'in_house', statusSince: null, ojtPartnerId: null },
  ])
  expect(await q(sql`select count(*)::int as n from magang`)).toEqual([{ n: 0 }])
  expect(await undone()).toHaveLength(3)
})

test('undo answers null step for Lulus', async () => {
  const { hotel, dosen } = await setup()
  const lulus = await makeStudent({ nim: '25FBS1001', ...fbs, status: 'lulus', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'kembali' })
  expect(await undoStepOf(db, lulus.profileId)).toBeNull()
  expect((await history(lulus.profileId)).magangUndo).toBeNull()
  // The skip names why: the student is Lulus, and the Urungkan that takes it back
  const lulusSkip = skip(lulus, '25FBS1001', 'LANGKAH_BERUBAH', 'Sudah Lulus, jadi langkah magangnya tidak diurungkan lagi. Urungkan lulus dulu bila Lulus-nya salah.')
  for (const step of ['mulai', 'pindah', 'kembali', 'berhenti']) {
    expect(await (await undo([lulus.profileId], step)).json()).toEqual({ changed: 0, changedIds: [], skipped: [lulusSkip] })
  }
  expect(await magangOf(lulus.profileId)).toMatchObject([{ ended_as: 'kembali' }])
  // Nor for an entry a later program grew from
  const naik = await makeStudent({ nim: '25FBS1002', ...fbs, status: 'naik_program', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: naik.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'kembali' })
  expect(await undoStepOf(db, naik.profileId)).toBeNull()
  expect(await undone()).toEqual([])
})

test('history.magangUndo matches undoStepOf', async () => {
  const b = await makePartner('Hotel B')
  const none = await makeStudent({ nim: '26FBS1001', ...fbs })
  const started = await training('26FBS1002')
  const moved = await training('26FBS1003')
  await post('/api/magang/move', { target: { ids: [moved.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  const returned = await training('26FBS1004')
  await back([returned.profileId], '2026-10-10')
  const away = await training('26FBS1005')
  await patch(away.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  const cases: [string, string | null][] = [[none.profileId, null], [started.profileId, 'mulai'], [moved.profileId, 'pindah'], [returned.profileId, 'kembali'], [away.profileId, 'berhenti']]
  for (const [id, step] of cases) {
    expect(await undoStepOf(db, id)).toBe(step)
    expect((await history(id)).magangUndo).toBe(step)
  }
})

test('Perbaiki a first place\'s day moves the Training period\'s start, and Perbaiki the Kembali day moves the In house period\'s start', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-20')
  const first = firstRow(await placeIds(s.profileId))
  const m = firstRow(await magangIds(s.profileId))
  expect((await fix(first, { startedOn: '2026-08-25' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-08-25', ended_on: '2026-10-20' }])
  expect((await fixMagang(m, { endedOn: '2026-10-22' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-08-25', ended_on: '2026-10-22' }])
  expect(await periodRows(s.profileId)).toEqual([
    { seq: 1, status: 'in_house', started_on: '2026-08-01', magang_id: null },
    { seq: 2, status: 'training', started_on: '2026-08-25', magang_id: m },
    { seq: 3, status: 'in_house', started_on: '2026-10-22', magang_id: m },
  ])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-22' })
  expect(await fixed()).toHaveLength(2)
  // One transaction: a period that can't move leaves the place's day as it was (Training can't start before the In house before it)
  expect(await errorOf(await fix(first, { startedOn: '2026-07-31' }))).toEqual([400, 'PERIOD_DATE'])
  expect(defined((await magangOf(s.profileId))[0]).started_on).toBe('2026-08-25')
  // The two copies of each day are tied by the database rules: break either and the nightly check says so
  const TRAINING_DAY = 'a Training period with no magang, or not starting on its magang\'s first place day'
  const END_DAY = 'a period a magang\'s end began that does not start on that magang\'s end day'
  expect([await brokenRule(TRAINING_DAY), await brokenRule(END_DAY)]).toEqual(['pass', 'pass'])
  await ownerDb.execute(sql`update magang_places set started_on = '2026-08-26' where id = ${first}`)
  expect(await brokenRule(TRAINING_DAY)).toBe('broken')
  await ownerDb.execute(sql`update magang set ended_on = '2026-10-23' where id = ${m}`)
  expect(await brokenRule(END_DAY)).toBe('broken')
})

// Task 1's review: a Perbaiki that moved the place day and the end day together depended on row order. Each route moves
// one dated row now, so a one-place magang is moved past its old end in two steps, each checked against what is stored.
test('a one-place magang moves past its old end the end first, then the place day; the other order is refused, naming the end', async () => {
  const s = await training()
  await back([s.profileId], '2026-09-10')
  const first = firstRow(await placeIds(s.profileId))
  const m = firstRow(await magangIds(s.profileId))
  const late = await fix(first, { startedOn: '2026-09-15' })
  expect([late.status, (await late.json()).error]).toEqual([400, { code: 'PLACE_DATE_ORDER', message: 'Magang ini berakhir 10 Sep 2026. Pilih tanggal pada atau sebelum itu, atau perbaiki tanggal berakhirnya dulu.' }])
  expect((await fixMagang(m, { endedOn: '2026-09-20' })).status).toBe(204)
  expect((await fix(first, { startedOn: '2026-09-15' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-15', ended_on: '2026-09-20' }])
  expect((await periodRows(s.profileId)).map((p) => p.started_on)).toEqual(['2026-08-01', '2026-09-15', '2026-09-20'])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('Perbaiki refuses an end day on a running magang', async () => {
  const s = await training()
  const m = firstRow(await magangIds(s.profileId))
  expect(await errorOf(await fixMagang(m, { endedOn: '2026-10-01' }))).toEqual([400, 'NO_END_DATE'])
  expect((await magangOf(s.profileId))[0]).toMatchObject({ ended_on: null, ended_as: null })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01' })
  expect(await fixed()).toEqual([])
  expect(await errorOf(await fixMagang(crypto.randomUUID(), { endedOn: '2026-10-01' }))).toEqual([404, 'MAGANG_NOT_FOUND'])
})

test('Perbaiki keeps each place between its neighbours and the magang\'s end, naming the days', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel C')).id, on: '2026-10-20' })
  await back([s.profileId], '2026-10-30')
  const ids = await placeIds(s.profileId)
  const a = defined(ids[0])
  const b = defined(ids[1])
  const c = defined(ids[2])
  const m = firstRow(await magangIds(s.profileId))
  const order = (from: string, to: string) => ({ code: 'PLACE_DATE_ORDER', message: `Pilih tanggal setelah ${from} dan sebelum ${to}: tempat magang berurutan menurut tanggal mulainya.` })
  // A place starts after the one before it and before the one after it: an equal day is refused too, never a 500
  for (const [place, day, error] of [[b, '2026-09-01', order('1 Sep 2026', '20 Okt 2026')], [b, '2026-10-20', order('1 Sep 2026', '20 Okt 2026')]] as const) {
    const res = await fix(place, { startedOn: day })
    expect([res.status, (await res.json()).error]).toEqual([400, error])
  }
  expect((await (await fix(a, { startedOn: '2026-10-10' })).json()).error).toEqual({ code: 'PLACE_DATE_ORDER', message: 'Pilih tanggal sebelum 10 Okt 2026: tempat magang berurutan menurut tanggal mulainya.' })
  // The last place can't start after the magang ended, nor the magang end before it started
  expect(await errorOf(await fix(c, { startedOn: '2026-10-31' }))).toEqual([400, 'PLACE_DATE_ORDER'])
  const early = await fixMagang(m, { endedOn: '2026-10-19' })
  expect([early.status, (await early.json()).error]).toEqual([400, { code: 'BEFORE_MAGANG_START', message: 'Tempat magangnya yang terakhir, Hotel C, mulai 20 Okt 2026. Pilih tanggal pada atau setelahnya.' }])
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', started_on: '2026-09-01' }, { name: 'Hotel B', started_on: '2026-10-10' }, { name: 'Hotel C', started_on: '2026-10-20' }])
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-30' }])
  expect(await fixed()).toEqual([])
  // Inside the bounds, and In house's sejak follows the Kembali it began with
  expect((await fix(b, { startedOn: '2026-10-11' })).status).toBe(204)
  expect((await fix(c, { startedOn: '2026-10-30' })).status).toBe(204)
  expect((await fixMagang(m, { endedOn: '2026-11-02' })).status).toBe(204)
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', started_on: '2026-09-01' }, { name: 'Hotel B', started_on: '2026-10-11' }, { name: 'Hotel C', started_on: '2026-10-30' }])
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-11-02', ended_as: 'kembali' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-11-02' })
  expect(await fixed()).toHaveLength(3)
})

test('Perbaiki of an earlier magang leaves the newer one\'s Training sejak alone, and keeps it before the newer one began', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-01')
  const { ojtPartnerId, supervisorId } = await profile(s.profileId)
  await restart(s.profileId, { partnerId: ojtPartnerId!, supervisorId: supervisorId! }, '2026-10-15')
  const first = firstRow(await placeIds(s.profileId))
  const older = firstRow(await magangIds(s.profileId))
  expect((await fix(first, { startedOn: '2026-08-20' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-08-20', ended_on: '2026-10-01' }, { started_on: '2026-10-15', ended_on: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-10-15' })
  // An end past the newer magang's Mulai would make the two overlap: its period can't pass the next one
  expect(await errorOf(await fixMagang(older, { endedOn: '2026-10-16' }))).toEqual([400, 'PERIOD_DATE'])
})

// One owner per date (spec M-8): the day a magang stopped is the Cuti or Keluar's, which began that period
test('the Berhenti day is the status card\'s: Perbaiki on the magang refuses it and points there, Perbaiki on the Cuti moves both', async () => {
  const s = await training()
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  const m = firstRow(await magangIds(s.profileId))
  const refused = await fixMagang(m, { endedOn: '2026-10-07' })
  expect([refused.status, (await refused.json()).error]).toEqual([400, {
    code: 'BERHENTI_DATE', message: 'Magang ini berhenti karena statusnya Cuti. Ubah tanggal berhentinya lewat Perbaiki pada status Cuti di riwayat status mahasiswa.',
  }])
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-05', ended_as: 'berhenti' }])
  // The Cuti period on the status card carries the magang's end with it (the periods route, a Cuti that stopped a magang)
  const cuti = firstRow(await q(sql`select id from status_periods where student_profile_id = ${s.profileId} and status = 'cuti'`))
  const res = await call(app, 'PATCH', `/api/students/${s.profileId}/periods/${cuti.id}`, { cookie: await cookieFor(app), json: { startedOn: '2026-10-07' } })
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-07', ended_as: 'berhenti' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-07' })
  // Not before the place began, and a Keluar is the same
  const before = await call(app, 'PATCH', `/api/students/${s.profileId}/periods/${cuti.id}`, { cookie: await cookieFor(app), json: { startedOn: '2026-08-15' } })
  expect([before.status, (await before.json()).error.code]).toEqual([400, expect.stringMatching(/^(BEFORE_MAGANG_START|PERIOD_DATE)$/)])
  // So Urungkan berhenti is still on offer
  expect((await history(s.profileId)).magangUndo).toBe('berhenti')
  const k = await training('26FBS1002')
  await patch(k.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-05' })
  expect((await fixMagang(defined((await magangIds(k.profileId))[0]), { endedOn: '2026-10-06' })).status).toBe(400)
  // Kembali dari tempat magang is the magang's own, and Perbaiki on it still works
  const t = await training('26FBS1003')
  await back([t.profileId], '2026-10-10')
  expect((await fixMagang(defined((await magangIds(t.profileId))[0]), { endedOn: '2026-10-12' })).status).toBe(204)
})

test('Perbaiki changes a place\'s Tempat magang, and writes nothing when nothing changes', async () => {
  const s = await training()
  const first = firstRow(await placeIds(s.profileId))
  const b = await makePartner('Hotel B')
  expect((await fix(first, { partnerId: b.id })).status).toBe(204)
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel B', started_on: '2026-09-01' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: b.id })
  expect(await fixed()).toHaveLength(1)
  expect((await fix(first, { partnerId: b.id, startedOn: '2026-09-01' })).status).toBe(204)
  expect(await fixed()).toHaveLength(1)
  expect(await errorOf(await fix(first, { partnerId: crypto.randomUUID() }))).toEqual([404, 'PARTNER_NOT_FOUND'])
  expect(await errorOf(await fix(crypto.randomUUID(), { startedOn: '2026-09-02' }))).toEqual([404, 'MAGANG_PLACE_NOT_FOUND'])
  expect(await errorOf(await fix(first, { startedOn: tomorrow }))).toEqual([422, 'VALIDATION_ERROR'])
  // Place fields only: the dosen and the end are the magang's
  for (const json of [{ supervisorId: (await makeDosen()).id }, { endedOn: '2026-10-01' }, { from: '2026-09-02' }, { ojtPartnerId: b.id }]) expect(await errorOf(await fix(first, json))).toEqual([422, 'VALIDATION_ERROR'])
})

test('Perbaiki can\'t change a running magang\'s dosen; Ganti dosen pembimbing can', async () => {
  const s = await training()
  const m = firstRow(await magangIds(s.profileId))
  const sari = (await profile(s.profileId)).supervisorId
  const budi = await makeDosen({ name: 'Pak Budi' })
  const res = await fixMagang(m, { supervisorId: budi.id })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'USE_GANTI_DOSEN', message: 'Magang ini masih berjalan. Ganti dosen pembimbingnya lewat Ganti dosen pembimbing.' }])
  expect((await profile(s.profileId)).supervisorId).toBe(sari)
  expect(await fixed()).toEqual([])
  expect(await (await post('/api/magang/supervisor', { target: { ids: [s.profileId] }, supervisorId: budi.id })).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect((await profile(s.profileId)).supervisorId).toBe(budi.id)
})

test('Perbaiki may name a dosen no longer active on an ended magang; a non-dosen is refused by name', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-20')
  const m = firstRow(await magangIds(s.profileId))
  const gone = await makeDosen({ name: 'Pak Lama', isActive: false })
  expect((await fixMagang(m, { supervisorId: gone.id })).status).toBe(204)
  expect(defined((await magangOf(s.profileId))[0]).supervisor_id).toBe(gone.id)
  const notDosen = await createUser({ name: 'Bu Pimpinan', roles: ['pimpinan'] })
  const res = await fixMagang(m, { supervisorId: notDosen.id })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'NOT_A_LECTURER', message: 'Bu Pimpinan bukan dosen. Pilih dosen lain.' }])
  expect(defined((await magangOf(s.profileId))[0]).supervisor_id).toBe(gone.id)
  expect(await fixed()).toHaveLength(1)
})

test('Perbaiki refuses a Tempat magang equal to the place before or after it (TEMPAT_SAMA)', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  const hotelA = (await profile(s.profileId)).ojtPartnerId!
  const b = await makePartner('Hotel B')
  const c = await makePartner('Hotel C')
  await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10' })
  await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-20' })
  const ids = await placeIds(s.profileId)
  const first = defined(ids[0])
  const middle = defined(ids[1])
  const last = defined(ids[2])
  const same = (side: string) => ({ code: 'TEMPAT_SAMA', message: `Tempat magang ini sama dengan tempat ${side}nya. Bila pindahnya salah, pakai Urungkan pindah.` })
  const cases: [string, string, string][] = [[first, b.id, 'sesudah'], [middle, hotelA, 'sebelum'], [middle, c.id, 'sesudah'], [last, b.id, 'sebelum']]
  for (const [place, to, side] of cases) {
    const res = await fix(place, { partnerId: to })
    expect([res.status, (await res.json()).error]).toEqual([400, same(side)])
  }
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', started_on: '2026-09-01' }, { name: 'Hotel B', started_on: '2026-10-10' }, { name: 'Hotel C', started_on: '2026-10-20' }])
  expect(await fixed()).toEqual([])
  // Two places apart is no neighbour
  expect((await fix(last, { partnerId: hotelA })).status).toBe(204)
})

test('Perbaiki is refused once the student is Lulus', async () => {
  const { hotel, dosen } = await setup()
  const lulus = await makeStudent({ nim: '25FBS1001', ...fbs, status: 'lulus', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'kembali' })
  const first = firstRow(await placeIds(lulus.profileId))
  const m = firstRow(await magangIds(lulus.profileId))
  const locked = { code: 'MAGANG_LOCKED', message: 'Mahasiswa ini sudah Lulus, jadi magangnya tidak diubah lagi. Urungkan lulus dulu bila magangnya perlu diperbaiki.' }
  for (const res of [await fix(first, { startedOn: '2026-07-02' }), await fixMagang(m, { endedOn: '2026-10-19' })]) expect([res.status, (await res.json()).error]).toEqual([409, locked])
  expect(await magangOf(lulus.profileId)).toMatchObject([{ started_on: '2026-07-01', ended_on: '2026-10-20' }])
  expect(await fixed()).toEqual([])
  // A Lulus the upload made before 2026-11-28 (lulus_via 'unggah') is undone with Urungkan unggah laporan, and the refusal names that one
  const uploaded = await makeStudent({ nim: '25FBS1002', ...fbs, status: 'training', statusSince: '2026-08-01', ojtPartnerId: hotel.id, supervisorId: dosen.id, totalFee: 20_000_000, outstandingBalance: 0 })
  const body = new FormData()
  body.set('studentProfileId', uploaded.profileId)
  body.set('file', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  await graduateWithNilai(app, uploaded.profileId)
  await db.update(wisudaRecords).set({ lulusVia: 'unggah' }).where(eq(wisudaRecords.studentProfileId, uploaded.profileId))
  const res = await fix(defined((await placeIds(uploaded.profileId))[0]), { startedOn: '2026-08-02' })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'MAGANG_LOCKED', message: 'Mahasiswa ini sudah Lulus, jadi magangnya tidak diubah lagi. Urungkan unggah laporan dulu bila magangnya perlu diperbaiki.' }])
  // So does the status form's refusal
  expect((await (await patch(uploaded.profileId, { status: 'cuti', statusReason: 'Sakit' })).json()).error).toEqual({ code: 'STATUS_LOCKED', message: 'Status mahasiswa yang sudah Lulus tidak bisa diubah. Bila Lulus-nya keliru, pakai Urungkan unggah laporan dulu.' })
})

// One owner per date (spec §4): Training's day is the magang's Mulai, so it is fixed there, and moves the period with it
test('a Training Sejak is fixed through Perbaiki on the magang, which moves the Training period between its neighbours', async () => {
  const s = await training()
  const byHand = await patch(s.profileId, { statusSince: '2026-08-20' })
  expect(await errorOf(byHand)).toEqual([400, 'PERIOD_FROM_MAGANG'])
  const first = firstRow(await placeIds(s.profileId))
  expect((await fix(first, { startedOn: '2026-08-20' })).status).toBe(204)
  expect(defined((await magangOf(s.profileId))[0]).started_on).toBe('2026-08-20')
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-08-20' })
  // Not before the In house period it followed
  expect(await errorOf(await fix(first, { startedOn: '2026-07-31' }))).toEqual([400, 'PERIOD_DATE'])
  expect(defined((await magangOf(s.profileId))[0]).started_on).toBe('2026-08-20')
})

test('a Cuti Sejak edited by hand moves the day the magang stopped, not before the current place began', async () => {
  const s = await training()
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-20' })
  expect((await patch(s.profileId, { statusSince: '2026-10-15' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-15', ended_as: 'berhenti' }])
  expect((await history(s.profileId)).magangUndo).toBe('berhenti')
  const early = await patch(s.profileId, { statusSince: '2026-10-05' })
  expect([early.status, (await early.json()).error]).toEqual([400, { code: 'BEFORE_MAGANG_START', message: 'Tempat magangnya yang terakhir, Hotel B, mulai 10 Okt 2026. Pilih tanggal pada atau setelahnya.' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-15' })
  // A Keluar after the Cuti is a later step: its Sejak leaves the magang as it ended
  await patch(s.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-25' })
  expect((await patch(s.profileId, { statusSince: '2026-10-26' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-15' }])
})

test('an In house Sejak after Kembali is fixed through Perbaiki on the magang\'s end, which moves the period with it', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await back([s.profileId], '2026-10-20')
  expect(await errorOf(await patch(s.profileId, { statusSince: '2026-10-18' }))).toEqual([400, 'PERIOD_FROM_MAGANG'])
  const m = firstRow(await magangIds(s.profileId))
  expect((await fixMagang(m, { endedOn: '2026-10-18' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-18', ended_as: 'kembali' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-18' })
  expect((await history(s.profileId)).magangUndo).toBe('kembali')
  // Not before the current place began
  expect(await errorOf(await fixMagang(m, { endedOn: '2026-10-05' }))).toEqual([400, 'BEFORE_MAGANG_START'])
  expect(await profile(s.profileId)).toMatchObject({ statusSince: '2026-10-18' })
})

test('every place has a start except the first of an imported magang', async () => {
  const RULE = 'a magang place with no day that is not the first place of an imported magang'
  const { hotel, dosen } = await setup()
  // Made the way the import makes one with no Mulai magang (makeStudent mirrors it)
  const imported = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const [importedMagang] = await magangIds(imported.profileId)
  expect(await brokenRule(RULE)).toBe('pass')
  // A second undated place is refused by the database
  await expect(ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, started_on) values (${importedMagang}, ${(await makePartner('Hotel B')).id}, null)`))
    .rejects.toMatchObject({ cause: { code: '23505', constraint_name: 'magang_places_one_undated' } })
  expect(await brokenRule(RULE)).toBe('pass')
  // And a magang the app made has every day
  const s = await training('26FBS1002')
  const [first] = await placeIds(s.profileId)
  await ownerDb.execute(sql`update magang_places set started_on = null where id = ${first}`)
  expect(await brokenRule(RULE)).toBe('broken')
})

test('a magang with no place, or one that starts before the previous magang of its entry ended, is broken', async () => {
  const s = await training()
  await back([s.profileId], '2026-10-01')
  const { ojtPartnerId, supervisorId } = await profile(s.profileId)
  await restart(s.profileId, { partnerId: ojtPartnerId!, supervisorId: supervisorId! }, '2026-10-05')
  const [, newer] = await magangIds(s.profileId)
  const OVERLAP = 'a magang that starts before the previous magang of its entry ended'
  expect(await brokenRule(OVERLAP)).toBe('pass')
  await ownerDb.execute(sql`update magang_places set started_on = '2026-09-30' where magang_id = ${newer}`)
  expect(await brokenRule(OVERLAP)).toBe('broken')
  const NO_PLACE = 'a magang with no place'
  expect(await brokenRule(NO_PLACE)).toBe('pass')
  await ownerDb.execute(sql`delete from magang_places where magang_id = ${newer}`)
  expect(await brokenRule(NO_PLACE)).toBe('broken')
})

test('the database ties a period to its own entry\'s magang', async () => {
  const s = await training()
  const other = await training('26FBS1002')
  const [theirs] = await magangIds(other.profileId)
  await expect(ownerDb.execute(sql`update status_periods set magang_id = ${theirs} where student_profile_id = ${s.profileId} and current`))
    .rejects.toMatchObject({ cause: { code: '23503', constraint_name: 'status_periods_magang_fk' } })
})

test('magang dates before 2000 are refused by the table', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  await expect(ownerDb.execute(sql`insert into magang (student_profile_id, supervisor_id, ended_on, ended_as) values (${s.profileId}, ${dosen.id}, '1999-01-01', 'kembali')`))
    .rejects.toMatchObject({ cause: { constraint_name: 'magang_ended_floor' } })
  const { id } = firstRow(await q(sql`insert into magang (student_profile_id, supervisor_id, ended_on, ended_as) values (${s.profileId}, ${dosen.id}, '2000-01-01', 'kembali') returning id`) as { id: string }[])
  await expect(ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, started_on) values (${id}, ${hotel.id}, '1999-12-31')`)).rejects.toMatchObject({ cause: { constraint_name: 'magang_places_started_floor' } })
  await expect(ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, started_on) values (${id}, ${hotel.id}, '2000-01-01')`)).resolves.toBeDefined()
})

test('switching off a dosen who supervises names the students and says Staf Akademik acts', async () => {
  const { hotel, dosen } = await setup()
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id }
  await makeStudent({ nim: '26FBS1002', name: 'Budi', ...placed })
  await makeStudent({ nim: '26FBS1001', name: 'Ayu', ...placed })
  // A magang that ended is no longer supervised
  const returned = await makeStudent({ nim: '26FBS1003', name: 'Citra', ...placed })
  await back([returned.profileId], '2026-10-20')
  const expected = {
    code: 'STILL_SUPERVISING',
    message: 'Minta Staf Akademik mengganti dosen pembimbing 2 mahasiswa ini di halaman Magang: Ayu, Budi.',
    details: { students: [{ nim: '26FBS1001', name: 'Ayu' }, { nim: '26FBS1002', name: 'Budi' }] },
  }
  const off = await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } })
  expect([off.status, (await off.json()).error]).toEqual([409, expected])
  const demote = await call(app, 'PUT', `/api/users/${dosen.id}/roles`, { cookie: admin, json: { roles: ['pimpinan'] } })
  expect([demote.status, (await demote.json()).error]).toEqual([409, expected])
})

test('the supervisor filter ignores ended magang', async () => {
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id }
  const running = await makeStudent({ nim: '26FBS1001', ...placed })
  const returned = await makeStudent({ nim: '26FBS1002', ...placed })
  await back([returned.profileId], '2026-10-20')
  const fresh = await makeStudent({ nim: '26FBS1003', ...fbs })
  const cookie = await cookieFor(app)
  const list = async (query: string) => (await studentView(app, query, cookie)) as { items: { id: string }[]; facets: { supervisor: unknown } }
  expect((await list(`supervisor=${dosen.id}`)).items.map((x) => x.id)).toEqual([running.profileId])
  expect((await list('supervisor=none')).items.map((x) => x.id)).toEqual([returned.profileId, fresh.profileId])
  // The facet counts the same set as the filter
  expect((await list('')).facets.supervisor).toEqual([{ value: 'none', label: 'Tidak sedang magang', count: 2 }, { value: dosen.id, label: 'Bu Sari', count: 1 }])
  // A bulk action reaches the same students
  expect((await (await post('/api/magang/return', { target: { filter: { supervisor: [dosen.id] } }, on: '2026-10-21' }, cookie)).json()).changedIds).toEqual([running.profileId])
})

test('each Magang tab counts what it lists when clicked: Dosen pembimbing and lama6 only on Sedang magang, Nilai only after Kembali (SAK-38)', async () => {
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id }
  await makeStudent({ nim: '26FBS1001', ...placed })
  const returned = await makeStudent({ nim: '26FBS1002', ...placed })
  await back([returned.profileId], '2026-10-20')
  await makeStudent({ nim: '26FBS1003', ...fbs })
  const cookie = await cookieFor(app)
  const tabs = async (query: string) => Object.fromEntries(((await studentView(app, query, cookie)).facets.magang as { value: string; count: number }[]).map((f) => [f.value, f.count]))
  const all = { belum: 1, sedang: 1, menunggu_laporan: 1, tugas_akhir: 0, menunggu_lunas: 0 }
  // On Sedang magang with a Dosen pembimbing or lama6: the other tabs drop those filters when clicked, so their counts do too
  expect(await tabs(`magang=sedang&supervisor=${dosen.id}`)).toEqual(all)
  expect(await tabs('magang=sedang&lama6=true')).toEqual({ ...all, sedang: 0 })
  // Nilai stays on Menunggu laporan and Laporan diterima, and only there
  expect(await tabs('magang=menunggu_laporan&nilai=lulus')).toEqual({ ...all, menunggu_laporan: 0 })
})

test('the partner, kelas, angkatan and lama6 filters narrow the list', async () => {
  const { hotel: a, dosen } = await setup()
  const b = await makePartner('Hotel B')
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const monthsAgo = (n: number) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n); return witaDate(d) }
  const placed = { ojtPartnerId: a.id, supervisorId: dosen.id }
  const long = await makeStudent({ nim: '26FBS1001', cohortId: kelas.id, statusSince: '2025-01-01' })
  const recent = await makeStudent({ nim: '26FBS1002', ...fbs, intakeYear: 2025, statusSince: '2025-01-01' })
  const returned = await makeStudent({ nim: '26FBS1003', ...fbs, statusSince: '2025-01-01' })
  await start({ target: { ids: [long.profileId] }, ...placed, since: monthsAgo(7) })
  await start({ target: { ids: [recent.profileId] }, ...placed, since: monthsAgo(1) })
  await start({ target: { ids: [returned.profileId] }, ojtPartnerId: b.id, supervisorId: dosen.id, since: monthsAgo(8) })
  await back([returned.profileId], monthsAgo(1))
  // Imported with no Mulai magang: unknown
  const imported = await makeStudent({ nim: '26FBS1004', ...fbs, status: 'training', ...placed })
  const cookie = await cookieFor(app)
  const ids = async (query: string) => {
    const res = await call(app, 'GET', `/api/students?${query}`, { cookie })
    expect(res.status, await res.clone().text()).toBe(200)
    return ((await res.json()) as { items: { id: string }[] }).items.map((x) => x.id)
  }
  // Tempat magang: the running magang's place, or the latest one's for a student back from it
  expect(await ids(`partner=${b.id}`)).toEqual([returned.profileId])
  expect(await ids(`partner=${a.id}`)).toEqual([long.profileId, recent.profileId, imported.profileId])
  expect(await ids(`kelas=${kelas.id}`)).toEqual([long.profileId])
  expect(await ids('angkatan=25')).toEqual([recent.profileId])
  expect(await ids('angkatan=25&angkatan=26')).toEqual([long.profileId, recent.profileId, returned.profileId, imported.profileId])
  // An unknown Mulai may be long-running, so staff check it there too (ruling R8)
  expect(await ids('magang=sedang&lama6=true')).toEqual([long.profileId, imported.profileId])
  expect(await ids('magang=sedang&lama6=false')).toEqual([long.profileId, recent.profileId, imported.profileId])
  // Each of them lists its options with counts, as the other facets do: every option that exists, counted under the
  // other filters but not its own (ruling R9)
  const facets = async (query: string) => (await studentView(app, query, cookie)).facets
  const sedang = await facets(`magang=sedang&partner=${b.id}&angkatan=25`)
  expect(sedang.partner).toEqual([{ value: a.id, label: 'Hotel A', count: 1 }, { value: b.id, label: 'Hotel B', count: 0 }])
  expect(sedang.angkatan).toEqual([{ value: '26', count: 0 }, { value: '25', count: 0 }])
  expect((await facets('magang=sedang')).angkatan).toEqual([{ value: '26', count: 2 }, { value: '25', count: 1 }])
  expect((await facets('magang=sedang')).kelas).toEqual([{ value: kelas.id, label: 'FBS1-26A', count: 1 }, { value: 'none', label: 'Tanpa kelas', count: 2 }])
  expect((await facets(`magang=sedang&kelas=${kelas.id}`)).partner).toEqual([{ value: a.id, label: 'Hotel A', count: 1 }, { value: b.id, label: 'Hotel B', count: 0 }])
  // A bulk action's filter takes the same keys
  expect((await (await post('/api/magang/move', { target: { filter: { kelas: [kelas.id], lama6: true } }, ojtPartnerId: b.id }, cookie)).json()).changedIds).toEqual([long.profileId])
  // Longest at the tempat magang first: an unknown Mulai leads, so staff check it. A move keeps Mulai the first place's day.
  await post('/api/magang/move', { target: { ids: [imported.profileId] }, ojtPartnerId: b.id, on: monthsAgo(1) }, cookie)
  expect(await ids('magang=sedang&sort=magangStartedOn')).toEqual([imported.profileId, long.profileId, recent.profileId])
  const summary = await (await call(app, 'GET', `/api/students/${imported.profileId}`, { cookie })).json()
  expect(summary.magang).toMatchObject({ startedOn: null, placeSince: monthsAgo(1) })
}, 20_000) // Fifteen list reads, each with every facet: under a whole-suite run they take longer than the 5 s default

test('starting magang keeps this term\'s classes on their lists, marked; Kembali brings them back and joins any made meanwhile', async () => {
  const cookie = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id] })
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', cohortId: kelas.id, statusSince: '2026-08-01' })
  expect((await post('/api/class-offerings/generate', { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] }, cookie)).status).toBe(200)
  const rows = async (termId = term.id) => (await q(sql`select e.left_reason from enrollments e where e.student_profile_id = ${s.profileId} and e.term_id = ${termId} order by e.left_reason nulls first`)).map((r) => r.left_reason)
  expect(await rows()).toEqual([null, null])
  await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-09-01' }, cookie)
  // Away at the tempat magang: still on this term's lists, marked, and out of the KRS and the headcount
  expect(await rows()).toEqual(['status', 'status'])
  // A term made ahead while away takes nobody on Training
  const next = await makeTerm({ academicYear: 2026, kind: 'genap' })
  expect((await post('/api/class-offerings/generate', { termId: next.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] }, cookie)).status).toBe(200)
  expect(await rows(next.id)).toEqual([])
  // Kembali: the same rows come back, and the term made ahead is joined too (the owner, 2026-11-20)
  await back([s.profileId], '2026-10-20')
  expect([await rows(), await rows(next.id)]).toEqual([[null, null], [null, null]])
})
