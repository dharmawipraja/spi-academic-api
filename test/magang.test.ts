// Magang as its own record (spec 2026-11-17 §4–5): Mulai magang starts one, a status change out of Training ends it,
// and the Magang lists read it; Selesai, Pindah, Ganti pembimbing, Perbaiki and Batalkan the last step change it.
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
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, createUser, loginAs, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const q = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))] as Record<string, unknown>[]
// The profile with the Tempat OJT and pembimbing the lists read (latest_magang)
const profile = async (id: string) => (await db.select({ ...getTableColumns(studentProfiles), ojtPartnerId: latestMagang.partnerId, supervisorId: latestMagang.supervisorId })
  .from(studentProfiles).leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, id)))[0]
const magangOf = (id: string) => q(sql`select started_on, ended_on, ended_as, supervisor_id, since_before from magang where student_profile_id = ${id} order by created_at`)
const start = async (body: unknown, cookie?: string) => call(app, 'POST', '/api/magang/start', { cookie: cookie ?? (await cookieFor(app)), json: body })
const setup = async () => ({ hotel: await makePartner('Hotel A'), dosen: await makeDosen({ name: 'Bu Sari' }) })

test('start creates an ongoing magang, Training since the given day, with its place and pembimbing', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  const res = await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-11-01' })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  // The status's earlier day is kept, for Batalkan mulai magang
  expect(await magangOf(s.profileId)).toEqual([{ started_on: '2026-11-01', ended_on: null, ended_as: null, supervisor_id: dosen.id, since_before: '2026-08-01' }])
  expect(await q(sql`select pl.partner_id, pl.since from magang_places pl join magang m on m.id = pl.magang_id where m.student_profile_id = ${s.profileId}`)).toEqual([{ partner_id: hotel.id, since: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-11-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.started'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  // The student as the lists read it
  const summary = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(summary).toMatchObject({ status: 'training', magang: { state: 'sedang', startedOn: '2026-11-01', endedOn: null }, ojtPartner: { id: hotel.id, name: 'Hotel A' }, supervisor: { id: dosen.id, name: 'Bu Sari' } })
})

test('start without a day starts today', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  expect((await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).status).toBe(200)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: witaDate(new Date()) })
  expect((await magangOf(s.profileId))[0].started_on).toBe(witaDate(new Date()))
})

test('start skips and names students who are not In house', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const onLeave = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', status: 'cuti' })
  const res = await start({ target: { ids: [a.profileId, onLeave.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [a.profileId], skipped: [{ id: onLeave.profileId, nim: '26FBS1002', name: 'Budi', reason: 'BUKAN_IN_HOUSE' }] })
  expect(await profile(onLeave.profileId)).toMatchObject({ status: 'cuti', ojtPartnerId: null, supervisorId: null })
  expect(await magangOf(onLeave.profileId)).toEqual([])
  // A filter reaches every match the same way, the Magang page's Belum magang list included
  const b = await makeStudent({ nim: '26FBS1003', ...fbs })
  expect(await (await start({ target: { filter: { magang: ['belum'] } }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).json()).toEqual({ changed: 1, changedIds: [b.profileId], skipped: [] })
  expect((await profile(b.profileId)).status).toBe('training')
})

test('start refuses a pembimbing who is not an active dosen, an unknown Tempat OJT and a day after today', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const target = { ids: [a.profileId] }
  const gone = await makeDosen({ isActive: false })
  const notDosen = await start({ target, ojtPartnerId: hotel.id, supervisorId: gone.id })
  expect([notDosen.status, (await notDosen.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
  const unknown = await start({ target, ojtPartnerId: crypto.randomUUID(), supervisorId: dosen.id })
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  const future = await start({ target, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: tomorrow })
  expect([future.status, (await future.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  // Both are needed, and a typed name is not a Tempat OJT
  for (const body of [{ target, ojtPartnerId: hotel.id }, { target, supervisorId: dosen.id }, { target, ojtPartnerId: 'Hotel A', supervisorId: dosen.id }]) {
    expect((await start(body)).status).toBe(422)
  }
  expect(await profile(a.profileId)).toMatchObject({ status: 'in_house', ojtPartnerId: null })
  expect(await magangOf(a.profileId)).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.started'))).toEqual([])
})

const training = async (nim = '26FBS1001') => {
  const { hotel, dosen } = await setup()
  return makeStudent({ nim, ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
}
const patch = async (id: string, json: unknown) => call(app, 'PATCH', `/api/students/${id}`, { cookie: await cookieFor(app), json })

test('PATCH status training answers USE_MULAI_MAGANG', async () => {
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  const res = await patch(s.profileId, { status: 'training' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'USE_MULAI_MAGANG', message: 'Status Training dimulai dengan Mulai magang, dari halaman Magang atau kartu Magang mahasiswa.' })
  expect((await profile(s.profileId)).status).toBe('in_house')
})

test('PATCH from training to in_house answers USE_SELESAI_MAGANG', async () => {
  const s = await training()
  const res = await patch(s.profileId, { status: 'in_house' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'USE_SELESAI_MAGANG', message: 'Mahasiswa yang kembali dari tempat magang dicatat dengan Selesai magang di kartu Magang atau halaman Magang.' })
  expect((await profile(s.profileId)).status).toBe('training')
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
})

test('PATCH from training to cuti ends the magang as berhenti on the status day', async () => {
  const s = await training()
  expect((await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-05', ended_as: 'berhenti' }])
  // The profile keeps its last Tempat OJT and pembimbing, read from the latest magang
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-05' })
  expect((await profile(s.profileId)).ojtPartnerId).not.toBeNull()
  // A status day before Mulai would end the magang before it began
  const t = await training('26FBS1002')
  const early = await patch(t.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-08-31' })
  expect([early.status, (await early.json()).error.code]).toEqual([400, 'BEFORE_MAGANG_START'])
  expect((await profile(t.profileId)).status).toBe('training')
})

test('bulk-status skips Training students when moving to In house, and refuses Training as a target', async () => {
  const s = await training()
  const back = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'cuti' })
  const cookie = await cookieFor(app)
  const bulk = (json: unknown, path = '') => call(app, 'POST', `/api/students/bulk-status${path}`, { cookie, json })
  const target = { ids: [s.profileId, back.profileId] }
  // The count before the action matches what it does
  expect(await (await bulk({ target, status: 'in_house' }, '/preview')).json()).toMatchObject({ total: 2, changing: 1 })
  expect(await (await bulk({ target, status: 'in_house' })).json()).toEqual({ changed: 1, skipped: [{ nim: '26FBS1001', name: 'Test User', reason: 'SEDANG_MAGANG' }] })
  expect((await profile(s.profileId)).status).toBe('training')
  expect((await profile(back.profileId)).status).toBe('in_house')
  const toTraining = await bulk({ target, status: 'training' })
  expect([toTraining.status, (await toTraining.json()).error.code]).toEqual([400, 'USE_MULAI_MAGANG'])
  // Keluar ends the magang as berhenti, like the form
  expect(await (await bulk({ target: { ids: [s.profileId] }, status: 'keluar', reason: 'Pindah kampus', since: '2026-10-10' })).json()).toEqual({ changed: 1, skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-10', ended_as: 'berhenti' }])
})

test('bulk-status dated before a current place began names every such student and changes nobody', async () => {
  const { hotel, dosen } = await setup()
  const early = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const fine = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const moved = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  await post('/api/magang/move', { target: { ids: [moved.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-09-20' })
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie: await cookieFor(app), json: { target: { ids: [moved.profileId, fine.profileId, early.profileId] }, status: 'cuti', reason: 'Sakit', since: '2026-09-15' } })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toMatchObject({ code: 'BEFORE_MAGANG_START', details: { nims: ['26FBS1001', '26FBS1003'] } })
  for (const s of [early, fine, moved]) expect((await profile(s.profileId)).status).toBe('training')
  expect(await magangOf(fine.profileId)).toMatchObject([{ ended_as: null }])
})

test('magang facet ignores Lulus and Naik program entries', async () => {
  const { hotel, dosen } = await setup()
  const fresh = await makeStudent({ nim: '26FBS1001', ...fbs })
  const out = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const back = await makeStudent({ nim: '26FBS1003', ...fbs, statusSince: '2026-11-01' })
  await insertMagang(db, { profileId: back.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-09-01', endedOn: '2026-11-01', endedAs: 'selesai' })
  // A graduate's magang is done, and a Naik program entry is history: neither is in any Magang list. Each student's
  // current D2 entry is, as a fresh In house.
  const lulus = await makeStudent({ nim: '25FBS1001', ...fbs, status: 'lulus', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'selesai' })
  const afterLulus = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: lulus.userId })
  const naik = await makeStudent({ nim: '25FBS1002', ...fbs, status: 'naik_program' })
  const afterNaik = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd2', userId: naik.userId })
  const cookie = await cookieFor(app)
  const list = async (query: string) => (await (await call(app, 'GET', `/api/students?${query}`, { cookie })).json()) as { items: { id: string }[]; facets: { magang: unknown } }
  const ids = async (query: string) => (await list(query)).items.map((s) => s.id)

  const belum = [afterLulus.profileId, afterNaik.profileId, fresh.profileId]
  expect(await ids('magang=belum')).toEqual(belum)
  expect(await ids('magang=belum&status=in_house&status=lulus&status=naik_program')).toEqual(belum)
  expect(await ids('magang=sedang')).toEqual([out.profileId])
  // Back from the hotel with a selesai magang: waiting for the laporan
  expect(await ids('magang=menunggu_laporan')).toEqual([back.profileId])
  expect((await list('')).facets.magang).toEqual([{ value: 'belum', count: 3 }, { value: 'sedang', count: 1 }, { value: 'menunggu_laporan', count: 1 }])
  expect(((await list('magang=menunggu_laporan')).items[0] as unknown as { magang: unknown }).magang).toEqual({ state: 'menunggu_laporan', startedOn: '2026-09-01', endedOn: '2026-11-01', endedAs: 'selesai', placeSince: '2026-09-01' })

  // Mulai and Selesai magang sort with the unknown last, both ways
  const both = 'magang=sedang&magang=menunggu_laporan'
  expect(await ids(`${both}&sort=magangStartedOn`)).toEqual([back.profileId, out.profileId])
  expect(await ids(`${both}&sort=magangStartedOn&dir=desc`)).toEqual([out.profileId, back.profileId])
  expect(await ids(`${both}&sort=magangEndedOn`)).toEqual([back.profileId, out.profileId])
  expect(await ids(`${both}&sort=magangEndedOn&dir=desc`)).toEqual([back.profileId, out.profileId])
})

test('history lists magang newest first with places', async () => {
  const a = await makePartner('Hotel A')
  const b = await makePartner('Hotel B')
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-10-01', ojtPartnerId: b.id, supervisorId: dosen.id })
  // An earlier magang that ended when the student went Cuti, made before the ongoing one
  const [ongoing] = await db.select({ id: magangPlaces.magangId }).from(magangPlaces)
  const earlier = await insertMagang(db, { profileId: s.profileId, supervisorId: dosen.id, partnerId: a.id, startedOn: '2026-03-01', endedOn: '2026-04-01', endedAs: 'berhenti' })
  await ownerDb.execute(sql`update magang set created_at = created_at - interval '1 day' where id = ${earlier}`)
  // The ongoing one moved to Hotel A on 1 November (Pindah tempat comes later; written here directly)
  await db.insert(magangPlaces).values({ magangId: ongoing.id, partnerId: a.id, since: '2026-11-01' })

  const res = await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie: await cookieFor(app) })
  expect(res.status).toBe(200)
  const h = await res.json()
  // The ongoing magang's newest step is the move
  expect(h.magangUndo).toBe('pindah')
  const sari = { id: dosen.id, name: 'Bu Sari' }
  expect(h.magang).toEqual([
    {
      id: ongoing.id, endedAs: null, startedOn: '2026-10-01', endedOn: null, supervisor: sari,
      places: [
        { id: expect.any(String), partner: { id: b.id, name: 'Hotel B' }, from: '2026-10-01', to: '2026-11-01' },
        { id: expect.any(String), partner: { id: a.id, name: 'Hotel A' }, from: '2026-11-01', to: null },
      ],
    },
    { id: earlier, endedAs: 'berhenti', startedOn: '2026-03-01', endedOn: '2026-04-01', supervisor: sari, places: [{ id: expect.any(String), partner: { id: a.id, name: 'Hotel A' }, from: '2026-03-01', to: '2026-04-01' }] },
  ])
})

const post = async (path: string, json: unknown, cookie?: string) => call(app, 'POST', path, { cookie: cookie ?? (await cookieFor(app)), json })
const places = (id: string) => q(sql`select t.name, pl.since from magang_places pl join magang m on m.id = pl.magang_id join partners t on t.id = pl.partner_id where m.student_profile_id = ${id} order by pl.since nulls first`)

test('the student summary reads Tempat OJT and pembimbing from the latest magang, with no copy on the profile', async () => {
  expect(await q(sql`select column_name from information_schema.columns where table_name = 'student_profiles' and column_name in ('ojt_partner_id', 'supervisor_id')`)).toEqual([])
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id }
  const moved = await makeStudent({ nim: '26FBS1001', ...placed })
  const back = await makeStudent({ nim: '26FBS1002', ...placed })
  const b = await makePartner('Hotel B')
  expect((await post('/api/magang/move', { target: { ids: [moved.profileId, back.profileId] }, ojtPartnerId: b.id, on: '2026-10-01' })).status).toBe(200)
  expect((await post('/api/magang/finish', { target: { ids: [back.profileId] }, on: '2026-10-20' })).status).toBe(200)
  const summary = async (id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()
  const atB = { ojtPartner: { id: b.id, name: 'Hotel B' }, supervisor: { id: dosen.id, name: 'Bu Sari' } }
  expect(await summary(moved.profileId)).toMatchObject({ status: 'training', ...atB })
  // Back from magang: the last place stays on the summary
  expect(await summary(back.profileId)).toMatchObject({ status: 'in_house', ...atB, magang: { endedAs: 'selesai' } })
})

// Drizzle once wrote an inline subquery's columns without their table, and every value came back null: the view is joined by name
test('the latest-magang columns read right through the view', async () => {
  const s = await training()
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })
  await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-10-20' })
  const cols = { startedOn: latestMagang.startedOn, endedOn: latestMagang.endedOn, state: magangStateSql, placeSince: latestMagang.placeSince }
  expect(await db.select(cols).from(studentProfiles).leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, s.profileId)))
    .toEqual([{ startedOn: '2026-09-01', endedOn: '2026-10-20', state: 'menunggu_laporan', placeSince: '2026-10-01' }])
})

test('finish ends the magang as selesai and returns the student to In house on that day', async () => {
  const s = await training()
  const before = await q(sql`select count(*)::int as n from enrollments where student_profile_id = ${s.profileId}`)
  const res = await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-10-20' })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-20', ended_as: 'selesai' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  expect(await q(sql`select count(*)::int as n from enrollments where student_profile_id = ${s.profileId}`)).toEqual(before)
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.finished'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  const summary = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(summary.magang).toMatchObject({ state: 'menunggu_laporan', endedOn: '2026-10-20' })
})

test('the summary says how the latest magang ended and when its current place began', async () => {
  const s = await training()
  const summary = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()).magang
  // The first place begins on Mulai
  expect(await summary()).toMatchObject({ endedAs: null, placeSince: '2026-09-01' })
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })
  expect(await summary()).toMatchObject({ endedAs: null, placeSince: '2026-10-01' })
  expect((await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })).status).toBe(200)
  expect(await summary()).toMatchObject({ state: null, endedAs: 'berhenti', endedOn: '2026-10-05' })
})

test('finish without a day ends today', async () => {
  const s = await training()
  expect((await post('/api/magang/finish', { target: { ids: [s.profileId] } })).status).toBe(200)
  expect((await magangOf(s.profileId))[0].ended_on).toBe(witaDate(new Date()))
})

test('finish, move and supervisor skip and name students not in Training', async () => {
  const t = await training()
  const inHouse = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi' })
  const hotelB = await makePartner('Hotel B')
  const dosen = await makeDosen({ name: 'Pak Budi' })
  const target = { ids: [t.profileId, inHouse.profileId] }
  const gone = { id: inHouse.profileId, nim: '26FBS1002', name: 'Budi', reason: 'TIDAK_SEDANG_MAGANG' }
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: hotelB.id, on: '2026-10-01' })).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  expect(await (await post('/api/magang/supervisor', { target, supervisorId: dosen.id })).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  expect(await (await post('/api/magang/finish', { target })).json()).toEqual({ changed: 1, changedIds: [t.profileId], skipped: [gone] })
  // Finish again: now both are In house
  expect(await (await post('/api/magang/finish', { target })).json()).toEqual({ changed: 0, changedIds: [], skipped: expect.arrayContaining([{ id: t.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TIDAK_SEDANG_MAGANG' }, gone]) })
  expect(await magangOf(inHouse.profileId)).toEqual([])
})

test('finish refuses a day before Mulai', async () => {
  const s = await training()
  const res = await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-08-31' })
  expect(await res.json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TANGGAL_SELESAI' }] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training' })
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.finished'))).toEqual([])
})

test('move adds a place, keeps Training and its sejak, and the new place is the current one', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  const res = await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', since: null }, { name: 'Hotel B', since: '2026-10-10' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: b.id })
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.moved'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  // A second move, under the same pembimbing
  const { supervisorId } = await profile(s.profileId)
  const a = (await q(sql`select id from partners where name = 'Hotel A'`))[0].id as string
  expect(await (await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: a, on: '2026-10-20' })).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await profile(s.profileId)).toMatchObject({ ojtPartnerId: a, supervisorId })
})

test('move refuses a date not after the current place', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  const c = await makePartner('Hotel C')
  const target = { ids: [s.profileId] }
  const early = { id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TANGGAL_PINDAH' }
  // The first place starts with Mulai
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-09-01' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early] })
  await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10' })
  // And a later place starts on its own day
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-10' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early] })
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-09' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [early] })
  expect(await places(s.profileId)).toHaveLength(2)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.moved'))).toHaveLength(1)
})

test('move skips the same Tempat OJT, and refuses an unknown one and a pembimbing sent with it', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const a = hotel.id
  const target = { ids: [s.profileId] }
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: a, on: '2026-10-10' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TEMPAT_SAMA' }] })
  const unknown = await post('/api/magang/move', { target, ojtPartnerId: crypto.randomUUID() })
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  const b = await makePartner('Hotel B')
  // A new pembimbing is Ganti pembimbing, never part of a move (ruling R12), so Batalkan pindah undoes one step
  const withDosen = await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10', supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })
  expect([withDosen.status, (await withDosen.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  expect(await places(s.profileId)).toHaveLength(1)
  expect((await magangOf(s.profileId))[0].supervisor_id).toBe(dosen.id)
})

test('dosen moves only own Training students and gets no name of another dosen\'s student', async () => {
  const { hotel, dosen: me } = await setup()
  const other = await makeDosen({ name: 'Pak Lain' })
  const b = await makePartner('Hotel B')
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: me.id })
  const theirs = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Rahasia', status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotel.id, supervisorId: other.id })
  const inHouse = await makeStudent({ nim: '26FBS1003', ...fbs, name: 'Rumah' })
  const cookie = await loginAs(app, me)
  const move = (ids: string[], on = '2026-10-10') => post('/api/me/supervised-students/move', { ids, ojtPartnerId: b.id, on }, cookie)

  // Another dosen's student, and one not in Training: dropped without a word
  const res = await move([theirs.profileId, inHouse.profileId])
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 0, changedIds: [], skipped: [] })
  expect(await profile(theirs.profileId)).toMatchObject({ ojtPartnerId: hotel.id })
  expect(await places(theirs.profileId)).toHaveLength(1)
  // Own student moves, mixed with the other's, and the answer names only the own one
  expect(await (await move([mine.profileId, theirs.profileId])).json()).toEqual({ changed: 1, changedIds: [mine.profileId], skipped: [] })
  expect(await profile(mine.profileId)).toMatchObject({ status: 'training', ojtPartnerId: b.id })
  // Own student, same place: named (it is theirs)
  expect(await (await move([mine.profileId])).json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: mine.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TEMPAT_SAMA' }] })
  // Only a dosen
  expect((await post('/api/me/supervised-students/move', { ids: [mine.profileId], ojtPartnerId: hotel.id })).status).toBe(403)
  // The list the dosen reads carries Mulai and the day of the move
  const list = await (await call(app, 'GET', '/api/me/supervised-students', { cookie })).json()
  expect(list.items).toMatchObject([{ id: mine.profileId, startedOn: '2026-09-01', placeSince: '2026-10-10' }])
})

test('changeSupervisor updates the ongoing magang in place', async () => {
  const s = await training()
  const sari = await makeDosen({ name: 'Pak Budi' })
  const res = await post('/api/magang/supervisor', { target: { ids: [s.profileId] }, supervisorId: sari.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toHaveLength(1)
  expect((await magangOf(s.profileId))[0].supervisor_id).toBe(sari.id)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', supervisorId: sari.id })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.supervisor_changed'))
  expect(log).toMatchObject({ entityType: 'student', entityId: s.profileId })
  const off = await post('/api/magang/supervisor', { target: { ids: [s.profileId] }, supervisorId: (await makeDosen({ isActive: false })).id })
  expect([off.status, (await off.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
})

test('Ganti pembimbing to the current dosen changes nothing: not counted, not audited', async () => {
  const { hotel, dosen } = await setup()
  const placed = { ...fbs, status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: hotel.id }
  const same = await makeStudent({ nim: '26FBS1001', ...placed, supervisorId: dosen.id })
  const other = await makeStudent({ nim: '26FBS1002', ...placed, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })
  const stamp = async () => (await q(sql`select updated_at from magang where student_profile_id = ${same.profileId}`))[0].updated_at
  const before = await stamp()
  const res = await post('/api/magang/supervisor', { target: { ids: [same.profileId, other.profileId] }, supervisorId: dosen.id })
  expect(await res.json()).toEqual({ changed: 1, changedIds: [other.profileId], skipped: [] })
  expect(await stamp()).toEqual(before)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.supervisor_changed'))).toMatchObject([{ entityId: other.profileId }])
  expect(await q(sql`select count(*)::int as n from magang where supervisor_id = ${dosen.id}`)).toEqual([{ n: 2 }])
})

test('finish refuses a day before the current place began, and accepts the day it began', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  const target = { ids: [s.profileId] }
  await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10' })
  expect(await (await post('/api/magang/finish', { target, on: '2026-09-15' })).json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'TANGGAL_SELESAI' }] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training' })
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.finished'))).toEqual([])
  expect(await (await post('/api/magang/finish', { target, on: '2026-10-10' })).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect((await magangOf(s.profileId))[0]).toMatchObject({ ended_on: '2026-10-10', ended_as: 'selesai' })
})

test('Cuti dated before the current place began is refused like before Mulai', async () => {
  const s = await training()
  const b = await makePartner('Hotel B')
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  const res = await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-09-15' })
  expect([res.status, (await res.json()).error.code]).toEqual([400, 'BEFORE_MAGANG_START'])
  expect((await profile(s.profileId)).status).toBe('training')
})

// Batalkan the last magang step (spec §5) and Perbaiki data magang
const undo = (ids: string[], step: string) => post('/api/magang/undo', { ids, step })
const fix = async (placeId: string, json: unknown) => call(app, 'PATCH', `/api/magang/places/${placeId}`, { cookie: await cookieFor(app), json })
const placeIds = async (id: string) => (await q(sql`select pl.id from magang_places pl join magang m on m.id = pl.magang_id where m.student_profile_id = ${id} order by m.created_at, pl.since nulls first`)).map((r) => r.id as string)
const undone = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.undone'))
const fixed = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.fixed'))
const history = async (id: string) => (await (await call(app, 'GET', `/api/students/${id}/history`, { cookie: await cookieFor(app) })).json()) as { magangUndo: string | null }
const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]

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

test('undo mulai of a second magang leaves the first as the latest, its place and pembimbing included', async () => {
  const s = await training()
  const { ojtPartnerId: hotelA, supervisorId: sari } = await profile(s.profileId)
  const target = { ids: [s.profileId] }
  await post('/api/magang/finish', { target, on: '2026-10-01' })
  const b = await makePartner('Hotel B')
  await start({ target, ojtPartnerId: b.id, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id, since: '2026-10-15' })
  expect(await (await undo([s.profileId], 'mulai')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-01', ended_as: 'selesai' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-01', ojtPartnerId: hotelA, supervisorId: sari })
  // Back in Menunggu laporan, and the step to undo now is the Selesai
  expect((await history(s.profileId)).magangUndo).toBe('selesai')
})

test('undo pindah restores the previous place', async () => {
  const s = await training()
  const { ojtPartnerId: hotelA, supervisorId: sari } = await profile(s.profileId)
  const b = await makePartner('Hotel B')
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  expect((await history(s.profileId)).magangUndo).toBe('pindah')
  expect(await (await undo([s.profileId], 'pindah')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', since: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: hotelA, supervisorId: sari })
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
  expect(await undone()).toMatchObject([{ entityId: s.profileId }])
  // The place it deleted, day included, is kept in the audit row: nothing else remembers it
  expect((await undone())[0].after).toEqual({ step: 'pindah', deletedPlace: { partnerId: b.id, since: '2026-10-10' } })
  // One place left: its undo is Batalkan mulai magang
  expect((await history(s.profileId)).magangUndo).toBe('mulai')
})

test('undo selesai reopens and returns to Training', async () => {
  const s = await training()
  await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-10-20' })
  expect(await (await undo([s.profileId], 'selesai')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [] })
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: null, ended_as: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01' })
  expect(await undone()).toMatchObject([{ entityId: s.profileId, after: expect.objectContaining({ step: 'selesai' }) }])
})

test('undo selesai is no longer offered once another status followed it (ruling R13)', async () => {
  const s = await training()
  await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-10-20' })
  expect((await history(s.profileId)).magangUndo).toBe('selesai')
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-25' })
  await patch(s.profileId, { status: 'in_house', statusSince: '2026-11-01' })
  expect(await undoStepOf(db, s.profileId)).toBeNull()
  expect((await history(s.profileId)).magangUndo).toBeNull()
  expect(await (await undo([s.profileId], 'selesai')).json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'LANGKAH_BERUBAH' }] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-11-01' })
  expect((await magangOf(s.profileId))[0].ended_as).toBe('selesai')
  expect(await undone()).toEqual([])
})

test('the place-date rule finds a later place on or before its magang\'s Mulai', async () => {
  const s = await training()
  const rule = RULES.filter((r) => r.name === 'a magang place after the first that starts on or before its magang\'s Mulai')
  expect((await checkData(ownerDb, rule))[0].status).toBe('pass')
  const [{ id }] = await q(sql`select id from magang where student_profile_id = ${s.profileId}`)
  await ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, since) values (${id}, ${(await makePartner('Hotel B')).id}, '2026-09-01')`)
  expect((await checkData(ownerDb, rule))[0]).toMatchObject({ status: 'broken', count: 1 })
})

test('undo skips a student whose reopened magang would be under a dosen no longer active (PEMBIMBING_TIDAK_AKTIF), and undoes the rest', async () => {
  // Each student has a pembimbing of their own here
  const s = await training()
  const fine = await training('26FBS1002')
  const away = await training('26FBS1003')
  await post('/api/magang/finish', { target: { ids: [s.profileId, fine.profileId] }, on: '2026-10-20' })
  await patch(away.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  for (const x of [s, away]) await db.update(users).set({ isActive: false }).where(eq(users.id, (await profile(x.profileId)).supervisorId!))
  const off = (id: string, nim: string) => ({ id, nim, name: 'Test User', reason: 'PEMBIMBING_TIDAK_AKTIF' })
  expect(await (await undo([s.profileId, fine.profileId], 'selesai')).json()).toEqual({ changed: 1, changedIds: [fine.profileId], skipped: [off(s.profileId, '26FBS1001')] })
  expect(await (await undo([away.profileId], 'berhenti')).json()).toEqual({ changed: 0, changedIds: [], skipped: [off(away.profileId, '26FBS1003')] })
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-20' })
  expect((await magangOf(s.profileId))[0].ended_as).toBe('selesai')
  expect(await profile(away.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-05' })
  expect((await magangOf(away.profileId))[0].ended_as).toBe('berhenti')
  expect(await profile(fine.profileId)).toMatchObject({ status: 'training' })
  expect(await undone()).toMatchObject([{ entityId: fine.profileId }])
})

test('undo berhenti skips a student whose other program entry is In house, Training or Cuti (PROGRAM_LAIN_AKTIF), and undoes the rest', async () => {
  const k = await training()
  const c = await training('26FBS1002')
  await patch(k.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-05' })
  await patch(c.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  // Written directly: the API gives nobody a studying entry beside a Keluar one, but the table allows it
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', userId: k.userId })
  expect(await (await undo([k.profileId, c.profileId], 'berhenti')).json()).toEqual({
    changed: 1, changedIds: [c.profileId], skipped: [{ id: k.profileId, nim: '26FBS1001', name: 'Test User', reason: 'PROGRAM_LAIN_AKTIF' }],
  })
  expect(await profile(k.profileId)).toMatchObject({ status: 'keluar', statusReason: 'Pindah' })
  expect((await magangOf(k.profileId))[0].ended_as).toBe('berhenti')
  expect(await profile(c.profileId)).toMatchObject({ status: 'training' })
  expect(await undone()).toMatchObject([{ entityId: c.profileId }])
})

test('every bulk magang result names the ids it changed and each skipped student\'s id', async () => {
  const { hotel, dosen } = await setup()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  const off = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', status: 'cuti' })
  const target = { ids: [a.profileId, off.profileId] }
  const result = (reason: string) => ({ changed: 1, changedIds: [a.profileId], skipped: [{ id: off.profileId, nim: '26FBS1002', name: 'Budi', reason }] })
  expect(await (await start({ target, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-09-01' })).json()).toEqual(result('BUKAN_IN_HOUSE'))
  expect(await (await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-01' })).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await post('/api/magang/supervisor', { target, supervisorId: (await makeDosen({ name: 'Pak Budi' })).id })).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await post('/api/magang/finish', { target, on: '2026-10-20' })).json()).toEqual(result('TIDAK_SEDANG_MAGANG'))
  expect(await (await undo(target.ids, 'selesai')).json()).toEqual(result('LANGKAH_BERUBAH'))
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

test('undo skips a student whose last step differs with LANGKAH_BERUBAH and changes nothing for them', async () => {
  const s = await training()
  const fresh = await makeStudent({ nim: '26FBS1002', ...fbs, name: 'Budi', statusSince: '2026-08-01' })
  // A Cuti after the magang stopped, then another status day: the Berhenti is no longer the last thing that happened
  const later = await training('26FBS1003')
  await patch(later.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  await patch(later.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-07' })
  const before = await Promise.all([s, fresh, later].map((x) => profile(x.profileId)))
  const res = await undo([s.profileId, fresh.profileId, later.profileId], 'selesai')
  expect(await res.json()).toEqual({ changed: 0, changedIds: [], skipped: expect.arrayContaining([
    { id: s.profileId, nim: '26FBS1001', name: 'Test User', reason: 'LANGKAH_BERUBAH' }, { id: fresh.profileId, nim: '26FBS1002', name: 'Budi', reason: 'LANGKAH_BERUBAH' },
    { id: later.profileId, nim: '26FBS1003', name: 'Test User', reason: 'LANGKAH_BERUBAH' },
  ]) })
  expect(await Promise.all([s, fresh, later].map((x) => profile(x.profileId)))).toEqual(before)
  expect((await magangOf(s.profileId))[0].ended_as).toBeNull()
  expect(await undone()).toEqual([])
  expect((await history(later.profileId)).magangUndo).toBeNull()
  // The right step for one, a stale one for the other: only the first changes
  expect(await (await undo([s.profileId, fresh.profileId], 'mulai')).json()).toEqual({ changed: 1, changedIds: [s.profileId], skipped: [{ id: fresh.profileId, nim: '26FBS1002', name: 'Budi', reason: 'LANGKAH_BERUBAH' }] })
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
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'selesai' })
  expect(await undoStepOf(db, lulus.profileId)).toBeNull()
  expect((await history(lulus.profileId)).magangUndo).toBeNull()
  for (const step of ['mulai', 'pindah', 'selesai', 'berhenti']) {
    expect(await (await undo([lulus.profileId], step)).json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: lulus.profileId, nim: '25FBS1001', name: 'Test User', reason: 'LANGKAH_BERUBAH' }] })
  }
  expect(await magangOf(lulus.profileId)).toMatchObject([{ ended_as: 'selesai' }])
  // Nor for an entry a later program grew from
  const naik = await makeStudent({ nim: '25FBS1002', ...fbs, status: 'naik_program', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: naik.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'selesai' })
  expect(await undoStepOf(db, naik.profileId)).toBeNull()
  expect(await undone()).toEqual([])
})

test('history.magangUndo matches undoStepOf', async () => {
  const b = await makePartner('Hotel B')
  const none = await makeStudent({ nim: '26FBS1001', ...fbs })
  const started = await training('26FBS1002')
  const moved = await training('26FBS1003')
  await post('/api/magang/move', { target: { ids: [moved.profileId] }, ojtPartnerId: b.id, on: '2026-10-10' })
  const back = await training('26FBS1004')
  await post('/api/magang/finish', { target: { ids: [back.profileId] }, on: '2026-10-10' })
  const away = await training('26FBS1005')
  await patch(away.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  const cases: [string, string | null][] = [[none.profileId, null], [started.profileId, 'mulai'], [moved.profileId, 'pindah'], [back.profileId, 'selesai'], [away.profileId, 'berhenti']]
  for (const [id, step] of cases) {
    expect(await undoStepOf(db, id)).toBe(step)
    expect((await history(id)).magangUndo).toBe(step)
  }
})

test('fix moves Training sejak with the first place\'s from', async () => {
  const s = await training()
  const [first] = await placeIds(s.profileId)
  const res = await fix(first, { from: '2026-08-25' })
  expect(res.status).toBe(204)
  expect((await magangOf(s.profileId))[0].started_on).toBe('2026-08-25')
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-08-25' })
  expect(await fixed()).toMatchObject([{ entityType: 'student', entityId: s.profileId }])
})

test('fix refuses endedOn on an ongoing magang', async () => {
  const s = await training()
  const [first] = await placeIds(s.profileId)
  expect(await errorOf(await fix(first, { endedOn: '2026-10-01' }))).toEqual([400, 'NO_END_DATE'])
  expect((await magangOf(s.profileId))[0]).toMatchObject({ ended_on: null, ended_as: null })
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01' })
  expect(await fixed()).toEqual([])
})

test('fix keeps each place between its neighbours and the magang\'s end', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel C')).id, on: '2026-10-20' })
  await post('/api/magang/finish', { target, on: '2026-10-30' })
  const [a, b, c] = await placeIds(s.profileId)
  // A place starts after the one before it and before the one after it: an equal day is refused too, never a 500
  expect(await errorOf(await fix(b, { from: '2026-09-01' }))).toEqual([400, 'PLACE_DATE_ORDER'])
  expect(await errorOf(await fix(b, { from: '2026-10-20' }))).toEqual([400, 'PLACE_DATE_ORDER'])
  expect(await errorOf(await fix(a, { from: '2026-10-10' }))).toEqual([400, 'PLACE_DATE_ORDER'])
  // The last place can't start after the magang ended, nor the magang end before it started
  const late = await fix(c, { from: '2026-10-31' })
  expect(await late.json()).toMatchObject({ error: { code: 'BEFORE_MAGANG_START', message: expect.stringContaining('sebelum tanggal selesainya') } })
  const early = await fix(c, { endedOn: '2026-10-19' })
  expect(await early.json()).toMatchObject({ error: { code: 'BEFORE_MAGANG_START', message: expect.stringContaining('tempat OJT terakhirnya') } })
  // Only the last place carries the end
  expect(await errorOf(await fix(b, { endedOn: '2026-10-25' }))).toEqual([400, 'NO_END_DATE'])
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', since: null }, { name: 'Hotel B', since: '2026-10-10' }, { name: 'Hotel C', since: '2026-10-20' }])
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-09-01', ended_on: '2026-10-30' }])
  expect(await fixed()).toEqual([])
  // Inside the bounds, and In house's sejak follows the Selesai it began with
  expect((await fix(b, { from: '2026-10-11' })).status).toBe(204)
  expect((await fix(c, { from: '2026-10-30' })).status).toBe(204)
  expect((await fix(c, { endedOn: '2026-11-02' })).status).toBe(204)
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', since: null }, { name: 'Hotel B', since: '2026-10-11' }, { name: 'Hotel C', since: '2026-10-30' }])
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-11-02', ended_as: 'selesai' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-11-02' })
  expect(await fixed()).toHaveLength(3)
})

test('fix of an earlier magang leaves the newer one\'s Training sejak alone', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  await post('/api/magang/finish', { target, on: '2026-10-01' })
  const { ojtPartnerId, supervisorId } = await profile(s.profileId)
  await start({ target, ojtPartnerId, supervisorId, since: '2026-10-15' })
  const [first] = await placeIds(s.profileId)
  expect((await fix(first, { from: '2026-08-20' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ started_on: '2026-08-20', ended_on: '2026-10-01' }, { started_on: '2026-10-15', ended_on: null }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-10-15' })
})

test('fix of the day a magang stopped moves the Cuti sejak it began with', async () => {
  const s = await training()
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' })
  const [first] = await placeIds(s.profileId)
  expect((await fix(first, { endedOn: '2026-10-07' })).status).toBe(204)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-07', ended_as: 'berhenti' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-07' })
  // So Batalkan berhenti magang is still on offer
  expect((await history(s.profileId)).magangUndo).toBe('berhenti')
})

test('fix changes Tempat OJT and pembimbing, and writes nothing when nothing changes', async () => {
  const s = await training()
  const [first] = await placeIds(s.profileId)
  const b = await makePartner('Hotel B')
  const budi = await makeDosen({ name: 'Pak Budi' })
  expect((await fix(first, { ojtPartnerId: b.id, supervisorId: budi.id })).status).toBe(204)
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel B', since: null }])
  expect((await magangOf(s.profileId))[0].supervisor_id).toBe(budi.id)
  expect(await profile(s.profileId)).toMatchObject({ status: 'training', statusSince: '2026-09-01', ojtPartnerId: b.id, supervisorId: budi.id })
  expect(await fixed()).toHaveLength(1)
  expect((await fix(first, { ojtPartnerId: b.id, from: '2026-09-01' })).status).toBe(204)
  expect(await fixed()).toHaveLength(1)
  expect(await errorOf(await fix(first, { ojtPartnerId: crypto.randomUUID() }))).toEqual([404, 'PARTNER_NOT_FOUND'])
  expect(await errorOf(await fix(first, { supervisorId: (await makeDosen({ isActive: false })).id }))).toEqual([400, 'NOT_A_LECTURER'])
  expect(await errorOf(await fix(crypto.randomUUID(), { from: '2026-09-02' }))).toEqual([404, 'MAGANG_PLACE_NOT_FOUND'])
  expect(await errorOf(await fix(first, { from: tomorrow }))).toEqual([422, 'VALIDATION_ERROR'])
})

test('Perbaiki may name a dosen no longer active on an ended magang; an ongoing one still needs an active dosen, and a non-dosen is refused', async () => {
  const s = await training()
  const ongoing = await training('26FBS1002')
  await post('/api/magang/finish', { target: { ids: [s.profileId] }, on: '2026-10-20' })
  const gone = await makeDosen({ name: 'Pak Lama', isActive: false })
  const [ended] = await placeIds(s.profileId)
  const [open] = await placeIds(ongoing.profileId)
  expect((await fix(ended, { supervisorId: gone.id })).status).toBe(204)
  expect((await magangOf(s.profileId))[0].supervisor_id).toBe(gone.id)
  expect(await errorOf(await fix(open, { supervisorId: gone.id }))).toEqual([400, 'NOT_A_LECTURER'])
  const notDosen = await createUser({ name: 'Bu Pimpinan', roles: ['pimpinan'] })
  expect(await errorOf(await fix(ended, { supervisorId: notDosen.id }))).toEqual([400, 'NOT_A_LECTURER'])
  expect((await magangOf(s.profileId))[0].supervisor_id).toBe(gone.id)
  expect(await fixed()).toHaveLength(1)
})

test('Perbaiki refuses a Tempat OJT equal to the place before or after it (TEMPAT_SAMA)', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  const hotelA = (await profile(s.profileId)).ojtPartnerId!
  const b = await makePartner('Hotel B')
  const c = await makePartner('Hotel C')
  await post('/api/magang/move', { target, ojtPartnerId: b.id, on: '2026-10-10' })
  await post('/api/magang/move', { target, ojtPartnerId: c.id, on: '2026-10-20' })
  const [first, middle, last] = await placeIds(s.profileId)
  for (const [place, to] of [[first, b.id], [middle, hotelA], [middle, c.id], [last, b.id]]) {
    const res = await fix(place, { ojtPartnerId: to })
    expect([res.status, (await res.json()).error]).toEqual([400, { code: 'TEMPAT_SAMA', message: 'Tempat OJT ini sama dengan tempat sebelum atau sesudahnya.' }])
  }
  expect(await places(s.profileId)).toEqual([{ name: 'Hotel A', since: null }, { name: 'Hotel B', since: '2026-10-10' }, { name: 'Hotel C', since: '2026-10-20' }])
  expect(await fixed()).toEqual([])
  // Two places apart is no neighbour
  expect((await fix(last, { ojtPartnerId: hotelA })).status).toBe(204)
})

test('fix is refused once the student is Lulus', async () => {
  const { hotel, dosen } = await setup()
  const lulus = await makeStudent({ nim: '25FBS1001', ...fbs, status: 'lulus', statusSince: '2026-10-20' })
  await insertMagang(db, { profileId: lulus.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-07-01', endedOn: '2026-10-20', endedAs: 'selesai' })
  const [first] = await placeIds(lulus.profileId)
  const res = await fix(first, { from: '2026-07-02' })
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'MAGANG_LOCKED', message: 'Magang mahasiswa yang sudah Lulus atau Naik program tidak diubah lagi.' })
  expect(await magangOf(lulus.profileId)).toMatchObject([{ started_on: '2026-07-01' }])
  expect(await fixed()).toEqual([])
})

// Ruling R8: a Sejak edited by hand moves the magang date it stands for
test('a Training Sejak edited by hand moves Mulai, and may not reach the first move', async () => {
  const s = await training()
  expect((await patch(s.profileId, { statusSince: '2026-08-20' })).status).toBe(200)
  expect((await magangOf(s.profileId))[0].started_on).toBe('2026-08-20')
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  const late = await patch(s.profileId, { statusSince: '2026-10-10' })
  expect(late.status).toBe(400)
  expect((await late.json()).error).toMatchObject({ code: 'BEFORE_MAGANG_START', message: expect.stringContaining('pindah tempat') })
  expect(await profile(s.profileId)).toMatchObject({ statusSince: '2026-08-20' })
  expect((await magangOf(s.profileId))[0].started_on).toBe('2026-08-20')
  expect((await patch(s.profileId, { statusSince: '2026-10-09' })).status).toBe(200)
  expect((await magangOf(s.profileId))[0].started_on).toBe('2026-10-09')
})

test('a Cuti Sejak edited by hand moves the day the magang stopped, not before the current place began', async () => {
  const s = await training()
  await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await patch(s.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-20' })
  expect((await patch(s.profileId, { statusSince: '2026-10-15' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-15', ended_as: 'berhenti' }])
  expect((await history(s.profileId)).magangUndo).toBe('berhenti')
  const early = await patch(s.profileId, { statusSince: '2026-10-05' })
  expect(early.status).toBe(400)
  expect((await early.json()).error).toMatchObject({ code: 'BEFORE_MAGANG_START', message: expect.stringContaining('tempat OJT terakhirnya') })
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-10-15' })
  // A Keluar after the Cuti is a later step: its Sejak leaves the magang as it ended
  await patch(s.profileId, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-25' })
  expect((await patch(s.profileId, { statusSince: '2026-10-26' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-15' }])
})

test('an In house Sejak edited by hand after Selesai moves the magang\'s end, not before the current place began (ruling R14)', async () => {
  const s = await training()
  const target = { ids: [s.profileId] }
  await post('/api/magang/move', { target, ojtPartnerId: (await makePartner('Hotel B')).id, on: '2026-10-10' })
  await post('/api/magang/finish', { target, on: '2026-10-20' })
  expect((await patch(s.profileId, { statusSince: '2026-10-18' })).status).toBe(200)
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-18', ended_as: 'selesai' }])
  expect(await profile(s.profileId)).toMatchObject({ status: 'in_house', statusSince: '2026-10-18' })
  expect((await history(s.profileId)).magangUndo).toBe('selesai')
  const early = await patch(s.profileId, { statusSince: '2026-10-05' })
  expect(early.status).toBe(400)
  expect((await early.json()).error).toMatchObject({ code: 'BEFORE_MAGANG_START', message: expect.stringContaining('tempat OJT terakhirnya') })
  expect(await profile(s.profileId)).toMatchObject({ statusSince: '2026-10-18' })
  expect(await magangOf(s.profileId)).toMatchObject([{ ended_on: '2026-10-18' }])
})

test('magang dates before 2000 are refused by the table', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  const insert = (started: string, ended: string | null) => ownerDb.execute(sql`insert into magang (student_profile_id, supervisor_id, started_on, ended_on, ended_as)
    values (${s.profileId}, ${dosen.id}, ${started}, ${ended}, ${ended ? 'selesai' : null})`)
  await expect(insert('1999-12-31', null)).rejects.toMatchObject({ cause: { constraint_name: 'magang_started_floor' } })
  await expect(insert('2000-01-01', '2000-01-01')).resolves.toBeDefined()
  const [{ id }] = await q(sql`select id from magang`) as { id: string }[]
  await expect(ownerDb.execute(sql`insert into magang_places (magang_id, partner_id, since) values (${id}, ${hotel.id}, '1999-12-31')`)).rejects.toMatchObject({ cause: { constraint_name: 'magang_places_since_floor' } })
  const s2 = await makeStudent({ nim: '26FBS1002', ...fbs })
  await expect(ownerDb.execute(sql`insert into magang (student_profile_id, supervisor_id, ended_on, ended_as) values (${s2.profileId}, ${dosen.id}, '1999-01-01', 'selesai')`)).rejects.toMatchObject({ cause: { constraint_name: 'magang_ended_floor' } })
})
