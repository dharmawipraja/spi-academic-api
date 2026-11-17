// Magang as its own record (spec 2026-11-17 §4–5): Mulai magang starts one, a status change out of Training ends it,
// and the Magang lists read it. Selesai, Pindah, Ganti pembimbing and the undo steps follow in later tasks.
import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { magangPlaces } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const q = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))] as Record<string, unknown>[]
const profile = async (id: string) => (await db.select().from(studentProfiles).where(eq(studentProfiles.id, id)))[0]
const magangOf = (id: string) => q(sql`select started_on, ended_on, ended_as, supervisor_id, since_before from magang where student_profile_id = ${id} order by created_at`)
const start = async (body: unknown, cookie?: string) => call(app, 'POST', '/api/magang/start', { cookie: cookie ?? (await cookieFor(app)), json: body })
const setup = async () => ({ hotel: await makePartner('Hotel A'), dosen: await makeDosen({ name: 'Bu Sari' }) })

test('start creates an ongoing magang, Training since the given day, mirror set', async () => {
  const { hotel, dosen } = await setup()
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, statusSince: '2026-08-01' })
  const res = await start({ target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: dosen.id, since: '2026-11-01' })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1, skipped: [] })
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
  expect(await res.json()).toEqual({ changed: 1, skipped: [{ nim: '26FBS1002', name: 'Budi', reason: 'BUKAN_IN_HOUSE' }] })
  expect(await profile(onLeave.profileId)).toMatchObject({ status: 'cuti', ojtPartnerId: null, supervisorId: null })
  expect(await magangOf(onLeave.profileId)).toEqual([])
  // A filter reaches every match the same way, the Magang page's Belum magang list included
  const b = await makeStudent({ nim: '26FBS1003', ...fbs })
  expect(await (await start({ target: { filter: { magang: ['belum'] } }, ojtPartnerId: hotel.id, supervisorId: dosen.id })).json()).toEqual({ changed: 1, skipped: [] })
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

test('PATCH with Tempat OJT or pembimbing answers PLACEMENT_FIELDS_GONE and changes nothing', async () => {
  const s = await makeStudent({ nim: '26FBS1001', ...fbs })
  const { hotel, dosen } = await setup()
  for (const json of [{ ojtPartnerId: hotel.id }, { supervisorId: dosen.id }, { name: 'Ayu', ojtPartnerId: null }]) {
    const res = await patch(s.profileId, json)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toEqual({ code: 'PLACEMENT_FIELDS_GONE', message: 'Tempat OJT dan pembimbing diatur lewat Magang.' })
  }
  expect(await profile(s.profileId)).toMatchObject({ ojtPartnerId: null, supervisorId: null })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.entityType, 'student'))).toEqual([])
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
  expect(((await list('magang=menunggu_laporan')).items[0] as unknown as { magang: unknown }).magang).toEqual({ state: 'menunggu_laporan', startedOn: '2026-09-01', endedOn: '2026-11-01' })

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
  expect(h.magangUndo).toBeNull()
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
