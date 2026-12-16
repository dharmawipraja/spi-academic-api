// latest_magang: an entry's magang is its own latest, or after Naik program the one of the entry before it when both
// programs have their magang in the same semester (SPI 2026-12-01, PROGRAM_STRUCTURE); final_received_on is the day that
// decides the wisuda gelombang: the tugas akhir's for a program with one, else the laporan's
import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { PgDialect, getViewConfig } from 'drizzle-orm/pg-core'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { latestMagang, magang, magangPlaces, tugasAkhir } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { LEVELS, PROGRAM_STRUCTURE, hasTugasAkhir } from '../src/types.ts'
import type { Level } from '../src/types.ts'
import { call, cookieFor, lanjutBody, makeDosen, makePartner, makeStudent } from './helpers.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

// Back from the tempat magang with the laporan in: Kembali, then Unggah laporan akhir (fake Drive, test/setup.ts)
async function withLaporan(nim: string, level: Level) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level, status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  return s
}
// Lanjut program from that In house entry (it becomes Naik program); the new entry's id
async function lanjut(profileId: string, level: Level): Promise<string> {
  const res = await call(app, 'POST', `/api/students/${profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level }) })
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}
const rowOf = async (profileId: string) => (await db.select().from(latestMagang).where(eq(latestMagang.studentProfileId, profileId)))[0]

test('d2 magang carries to its d3 entry', async () => {
  const d2 = await withLaporan('24FBS1001', 'd2')
  const own = defined(await rowOf(d2.profileId))
  const d3 = await lanjut(d2.profileId, 'd3')
  expect(await rowOf(d3)).toMatchObject({ magangId: own.magangId, studentProfileId: d3, carried: true, laporanReceivedOn: own.laporanReceivedOn, finalReceivedOn: null })
  // The D2 entry keeps its own row
  expect(await rowOf(d2.profileId)).toMatchObject({ magangId: own.magangId, carried: false })
  // Readers of the view (plan Review Focus 1): the D3 is not Belum magang, and shows the D2's Tempat magang
  const cookie = await cookieFor(app)
  const belum = (await (await call(app, 'GET', '/api/students?magang=belum', { cookie })).json()) as { items: { id: string }[] }
  expect(belum.items.map((s) => s.id)).not.toContain(d3)
  const detail = (await (await call(app, 'GET', `/api/students/${d3}`, { cookie })).json()) as { ojtPartner: { id: string } | null }
  expect(detail.ojtPartner?.id).toBe(own.partnerId)
})

test('d1 magang does not carry to d2', async () => {
  const d1 = await withLaporan('24FBS1001', 'd1')
  const d2 = await lanjut(d1.profileId, 'd2')
  expect(await rowOf(d2)).toBeUndefined()
})

test('own magang wins', async () => {
  const d2 = await withLaporan('24FBS1001', 'd2')
  const d3 = await lanjut(d2.profileId, 'd3')
  const ownId = await insertMagang(db, { profileId: d3, supervisorId: (await makeDosen()).id, partnerId: (await makePartner('Hotel B')).id, startedOn: '2026-11-01' })
  expect(await rowOf(d3)).toMatchObject({ magangId: ownId, studentProfileId: d3, carried: false })
})

test('final_received_on is the laporan day, or for a program with a tugas akhir the tugas akhir day', async () => {
  const d1 = await withLaporan('24FBS1001', 'd1')
  const one = defined(await rowOf(d1.profileId))
  expect(one.laporanReceivedOn).not.toBeNull()
  expect(one.finalReceivedOn).toBe(one.laporanReceivedOn)

  const d3 = await withLaporan('24FBS1002', 'd3')
  expect(await rowOf(d3.profileId)).toMatchObject({ carried: false, finalReceivedOn: null })
  await db.insert(tugasAkhir).values({ studentProfileId: d3.profileId, driveId: 'drive-ta', name: 'ta.pdf', receivedOn: '2026-11-30', receivedAt: new Date('2026-11-30T03:00:00Z') })
  expect(await rowOf(d3.profileId)).toMatchObject({ finalReceivedOn: '2026-11-30' })
  // The magang row itself is untouched
  expect(defined((await db.select({ on: magang.laporanReceivedOn }).from(magang).where(eq(magang.studentProfileId, d3.profileId)))[0]).on).toBe(defined(await rowOf(d3.profileId)).laporanReceivedOn)
})

// started_on is the first place's day (null when the first place's day isn't known, even after a move); partner_id and
// place_since are the latest place's; a carried magang reads the same as on its own entry
test('started_on is the first place\'s day, partner and place_since the latest place\'s', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', status: 'in_house' })
  const dosen = (await makeDosen()).id
  const [a, b, c] = [await makePartner('Hotel A'), await makePartner('Hotel B'), await makePartner('Hotel C')]
  const known = await insertMagang(db, { profileId: s.profileId, supervisorId: dosen, partnerId: a.id, startedOn: '2026-02-01', endedOn: '2026-07-01', endedAs: 'kembali' })
  await db.insert(magangPlaces).values([{ magangId: known, partnerId: c.id, startedOn: '2026-05-01' }, { magangId: known, partnerId: b.id, startedOn: '2026-03-01' }])
  expect(await rowOf(s.profileId)).toMatchObject({ magangId: known, startedOn: '2026-02-01', partnerId: c.id, placeSince: '2026-05-01' })

  const t = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd2', status: 'in_house' })
  const unknown = await insertMagang(db, { profileId: t.profileId, supervisorId: dosen, partnerId: a.id, startedOn: null, endedOn: '2026-07-01', endedAs: 'kembali' })
  await db.insert(magangPlaces).values({ magangId: unknown, partnerId: b.id, startedOn: '2026-04-01' })
  expect(await rowOf(t.profileId)).toMatchObject({ magangId: unknown, startedOn: null, partnerId: b.id, placeSince: '2026-04-01' })

  // A later magang of the same entry is the one read
  const later = await insertMagang(db, { profileId: s.profileId, supervisorId: dosen, partnerId: b.id, startedOn: '2026-08-01' })
  expect(await rowOf(s.profileId)).toMatchObject({ magangId: later, startedOn: '2026-08-01', partnerId: b.id, placeSince: '2026-08-01' })
  // The whole view, as lists read it, holds the same rows as one lookup at a time
  const all = await db.select().from(latestMagang)
  expect(all.length).toBe(2)
  for (const row of all) expect(await rowOf(row.studentProfileId)).toEqual(row)
})

// The view writes its levels as literals; they must say what PROGRAM_STRUCTURE says
test('the view\'s level literals match PROGRAM_STRUCTURE', () => {
  const text = new PgDialect({ casing: 'snake_case' }).sqlToQuery(getViewConfig(latestMagang).query!).sql
  const carriedPairs = LEVELS.flatMap((from, i) => LEVELS.slice(i + 1)
    .filter((to) => PROGRAM_STRUCTURE[from].magangSemester === PROGRAM_STRUCTURE[to].magangSemester).map((to) => [from, to]))
  const pairsIn = text.match(/in \((\('d\d', 'd\d'\)(?:, \('d\d', 'd\d'\))*)\)/)?.[1]
  expect([...(pairsIn ?? '').matchAll(/\('(d\d)', '(d\d)'\)/g)].map((m) => [m[1], m[2]])).toEqual(carriedPairs)
  const taIn = text.match(/level in \(('d\d'(?:, 'd\d')*)\) then/)?.[1]
  expect([...(taIn ?? '').matchAll(/'(d\d)'/g)].map((m) => m[1])).toEqual(LEVELS.filter(hasTugasAkhir))
})
