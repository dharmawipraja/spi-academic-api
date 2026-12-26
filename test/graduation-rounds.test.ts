import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { wisudaEntries } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { uploadLaporan, luluskan } from '../src/modules/magang/laporan.ts'
import { updateRound } from '../src/modules/graduation/rounds.ts'
import { call, cookieFor, createUser, makeDosen, makePartner, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound, passNilai } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const body = { name: 'Gelombang 1 · 2027', registrationClosesOn: '2027-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123-456-7890 a.n. SPI Bali', ceremonyAt: null, location: null }
const create = async (json: object = body) => call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json })
const patch = async (id: string, json: object) => call(app, 'PATCH', `/api/graduation-rounds/${id}`, { cookie: await cookieFor(app), json })

test('staff create a round; the date and location can wait', async () => {
  const open = { ...body, registrationClosesOn: '2099-03-31' }
  const res = await create(open)
  expect(res.status).toBe(201)
  const round = await res.json()
  expect(round).toMatchObject({ ...open, closedAt: null, phase: 'pendaftaran_dibuka', kasirSyncedAt: null,
    counts: { belum_bayar: 0, belum_lunas: 0, terdaftar: 0, tidak_ikut: 0, menunggu: 0, sudah_diwisuda: 0, batal: 0, tidak_hadir: 0 } })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_created')))
  expect(log.entityId).toBe(round.id)
})

test('a second round waits until the first is closed', async () => {
  await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  expect((await create()).status).toBe(201)
  const second = await create({ ...body, name: 'Gelombang 2 · 2027' })
  expect(second.status).toBe(409)
  const { error } = await second.json()
  expect(error.code).toBe('ROUND_STILL_OPEN')
  expect(error.message).toBe('Gelombang 1 · 2027 masih terbuka. Tutup Gelombang 1 · 2027 dulu setelah upacaranya, lalu buka gelombang baru.')
})

test('a round name is used once', async () => {
  await makeRound({ name: body.name, closed: true })
  const res = await create()
  expect(res.status).toBe(409)
  const { error } = await res.json()
  expect(error.code).toBe('ROUND_NAME_TAKEN')
  expect(error.message).toBe('Nama Gelombang 1 · 2027 sudah dipakai gelombang lain. Pakai nama yang berbeda, misalnya dengan tahun atau nomor urutnya.')
})

test('a gelombang that is not there says to reload', async () => {
  const res = await patch(crypto.randomUUID(), { name: 'X' })
  expect(res.status).toBe(404)
  expect((await res.json()).error).toEqual({ code: 'ROUND_NOT_FOUND', message: 'Gelombang wisuda tidak ditemukan. Muat ulang halaman Wisuda, lalu coba lagi.' })
})

test('on a closed gelombang the ceremony date can not move back to the future, and the message says the gelombang is closed', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z', closed: true })
  const res = await patch(round.id, { ceremonyAt: '2099-06-12T01:00:00.000Z' })
  expect(res.status).toBe(409)
  const { error } = await res.json()
  expect(error.code).toBe('CEREMONY_PASSED')
  expect(error.message).toBe('Gelombang 1 · 2027 sudah ditutup (upacaranya 10 Jan 2026), jadi tanggal upacaranya tidak dipindah ke hari yang akan datang. Bila tanggalnya salah, isi tanggal lain yang sudah lewat.')
})

test('creating a round brings in everyone waiting, but not those who are Batal wisuda', async () => {
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  const waiting = await makeCandidate({ profileId: a.profileId, feePaid: true, laporanOn: '2026-03-01' })
  const batal = await makeCandidate({ profileId: b.profileId, batal: 'Keluar dari SPI', laporanOn: '2026-03-01' })
  expect(await (await call(app, 'GET', '/api/graduation-rounds', { cookie: await cookieFor(app) })).json()).toEqual({ rounds: [], waiting: 1 })

  const round = await (await create()).json()
  // The tick carried over, and biaya kuliah is lunas: Terdaftar
  expect(round.counts).toMatchObject({ belum_bayar: 0, terdaftar: 1 })
  const roundOf = async (id: string) => defined((await db.select({ roundId: wisudaStatus.roundId }).from(wisudaStatus).where(eq(wisudaStatus.recordId, id)))[0]).roundId
  expect(await roundOf(waiting.id)).toBe(round.id)
  expect(await roundOf(batal.id)).toBeNull()
  expect(await db.select({ joinedAt: wisudaEntries.joinedAt }).from(wisudaEntries)).toEqual([{ joinedAt: expect.any(Date) }])
  // The audit row names who joined (audit 2026-12-09)
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_created')))
  expect(log.after).toMatchObject({ joined: 1, joinedNims: ['24FBS1001'] })
})

test('opening a gelombang whose Pendaftaran tutup has passed takes in only those whose laporan came in by it', async () => {
  const early = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const late = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  const onTime = await makeCandidate({ profileId: early.profileId, laporanOn: '2026-03-31' })
  const after = await makeCandidate({ profileId: late.profileId, laporanOn: '2026-04-01' })
  const round = await (await create({ ...body, registrationClosesOn: '2026-03-31' })).json()
  const roundOf = async (id: string) => defined((await db.select({ roundId: wisudaStatus.roundId }).from(wisudaStatus).where(eq(wisudaStatus.recordId, id)))[0]).roundId
  expect([await roundOf(onTime.id), await roundOf(after.id)]).toEqual([round.id, null])
})

test('staff fill in the date and location later; a closed round keeps its deadline but its name, time and place can be corrected', async () => {
  const open = await makeRound()
  const res = await patch(open.id, { ceremonyAt: '2027-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ ceremonyAt: '2027-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_updated'))).toHaveLength(1)

  const closed = await makeRound({ name: 'Gelombang 2 · 2026', registrationClosesOn: '2026-03-31', closed: true })
  const fixed = await patch(closed.id, { name: 'Gelombang II · 2026', ceremonyAt: '2026-06-13T01:00:00.000Z', location: 'Tempat lain' })
  expect(fixed.status).toBe(200)
  expect(await fixed.json()).toMatchObject({ name: 'Gelombang II · 2026', ceremonyAt: '2026-06-13T01:00:00.000Z', location: 'Tempat lain' })
  for (const json of [{ registrationClosesOn: '2099-01-01' }, { paymentInstructions: 'Lain' }]) {
    const refused = await patch(closed.id, json)
    expect(refused.status).toBe(409)
    expect((await refused.json()).error.code).toBe('ROUND_CLOSED')
  }
  expect((await patch('00000000-0000-4000-8000-000000000000', { location: 'X' })).status).toBe(404)
})

test.each(['pimpinan', 'admin_sistem', 'mahasiswa'] as const)('%s cannot see rounds', async (role) => {
  expect((await call(app, 'GET', '/api/graduation-rounds', { cookie: await cookieFor(app, role) })).status).toBe(403)
})

test('moving Pendaftaran tutup later brings in students whose laporan came after the old one', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-03-31' })
  // Training with its magang, which the laporan ends
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const staff = await createUser({ roles: ['staf_akademik'] })
  const actor = { id: staff.id, ip: null }
  const late = await uploadLaporan({ studentProfileId: s.profileId, file: new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'laporan.pdf') }, actor, new Date('2026-04-02T02:00:00Z'))
  expect(late.outcome).toBe('diterima')
  await passNilai(s.profileId)
  expect((await luluskan({ ids: [s.profileId] }, actor, new Date('2026-04-02T03:00:00Z'))).changed).toBe(1)
  // A new Pendaftaran tutup before the laporan day changes nothing
  expect((await updateRound(round.id, { registrationClosesOn: '2026-04-01' }, actor, new Date('2026-04-03T02:00:00Z'))).joined).toBe(0)
  expect(defined((await db.select().from(wisudaStatus))[0]).roundId).toBeNull()
  // Staff are told how many came in, and the audit row keeps the count
  expect((await updateRound(round.id, { registrationClosesOn: '2026-04-15' }, actor, new Date('2026-04-03T02:00:00Z'))).joined).toBe(1)
  expect(defined((await db.select().from(wisudaStatus))[0]).roundId).toBe(round.id)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_updated'))
  expect(logs.map((l) => (l.after as { joined?: number }).joined).sort()).toEqual([0, 1])
})

test('a new Pendaftaran tutup that has passed still takes in those whose laporan came in by it', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-03-31' })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const actor = { id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null }
  expect((await uploadLaporan({ studentProfileId: s.profileId, file: new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'laporan.pdf') }, actor, new Date('2026-04-02T02:00:00Z'))).outcome).toBe('diterima')
  await passNilai(s.profileId)
  expect((await luluskan({ ids: [s.profileId] }, actor, new Date('2026-04-02T03:00:00Z'))).changed).toBe(1)
  // On 20 Apr staff set Pendaftaran tutup to 5 Apr: the laporan of 2 Apr was on time after all
  expect((await updateRound(round.id, { registrationClosesOn: '2026-04-05' }, actor, new Date('2026-04-20T02:00:00Z'))).joined).toBe(1)
  expect((await db.select().from(wisudaStatus))[0]).toMatchObject({ roundId: round.id, word: 'belum_bayar' })
})

test('the same ceremony time written another way is not an edit', async () => {
  const round = await makeRound({ ceremonyAt: '2027-06-12T01:00:00.000Z' })
  const res = await patch(round.id, { ceremonyAt: '2027-06-12T09:00:00+08:00' })
  expect(res.status).toBe(200)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_updated'))).toEqual([])
})

test('an open gelombang whose ceremony time passed is corrected to another past day, or postponed to a day to come (owner, 2026-12-09)', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' })
  expect((await patch(round.id, { ceremonyAt: '2026-01-12T02:00:00.000Z' })).status).toBe(200)
  // Not deleted while the ceremony stands in the past
  const del = await call(app, 'DELETE', `/api/graduation-rounds/${round.id}`, { cookie: await cookieFor(app) })
  expect([del.status, (await del.json()).error.code]).toEqual([409, 'ROUND_CEREMONY_PASSED'])
  // Postponed: noticed after the planned time, it moves to a day to come, and closing waits for it
  expect((await patch(round.id, { ceremonyAt: '2099-06-12T01:00:00.000Z' })).status).toBe(200)
  const close = await call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie: await cookieFor(app), json: { hadir: [] } })
  expect([close.status, (await close.json()).error.code]).toEqual([409, 'CEREMONY_NOT_PASSED'])
  // A ceremony still to come moves freely, and a gelombang with none yet takes one
  const coming = await makeRound({ name: 'Gelombang 2', closed: true, ceremonyAt: '2099-06-12T01:00:00.000Z', registrationClosesOn: '2099-03-31' })
  expect((await patch(coming.id, { ceremonyAt: '2099-07-12T01:00:00.000Z' })).status).toBe(200)
})
