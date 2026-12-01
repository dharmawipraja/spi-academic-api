import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { desc, eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import type { LulusVia } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { magang, tugasAkhir } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { witaDate } from '../src/lib/time.ts'
import type { AppEnv } from '../src/types.ts'
import { call, makeDosen, makePartner, profileOf, setStatus } from './helpers.ts'

// A round written straight to the database, open unless `closed`. It takes in no waiting student (opening one through the
// API does).
export async function makeRound(over: Partial<RoundInput> & { closed?: boolean } = {}) {
  const { closed, ceremonyAt, ...rest } = over
  const [round] = await db
    .insert(graduationRounds)
    .values({ name: 'Gelombang 1 · 2027', registrationClosesOn: '2027-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123', ...rest, ceremonyAt: ceremonyAt ? new Date(ceremonyAt) : null, closedAt: closed ? new Date() : null })
    .returning()
  return round
}

/**
 * A wisuda record written straight to the database as facts, made by Luluskan unless `via` says otherwise. With
 * `roundId`, its entry there: Tidak ikut with `tidakIkut`, and in a closed gelombang the `outcome` it ended as (Hadir
 * carries the fee tick, as closing requires). `batal` is Batal wisuda. With `laporanOn`, a finished magang whose laporan
 * came in that day (which decides the gelombang a student joins); without it there is none, as tests that need the
 * upload itself upload it.
 */
export async function makeCandidate(opts: {
  profileId: string; roundId?: string | null; feePaid?: boolean; tidakIkut?: string; outcome?: 'hadir' | 'tidak_hadir' | 'tidak_ikut'; batal?: string; via?: LulusVia; laporanOn?: string
}) {
  if (opts.laporanOn) {
    const dosen = (await makeDosen()).id
    const id = await insertMagang(db, { profileId: opts.profileId, supervisorId: dosen, partnerId: (await makePartner(`Hotel ${randomUUID().slice(0, 8)}`)).id, startedOn: opts.laporanOn, endedOn: opts.laporanOn, endedAs: 'kembali' })
    // Both nilai passed, as Luluskan needs (the dosen pembimbing as penguji)
    await db.update(magang).set({
      laporanDriveId: `drive-${id}`, laporanName: 'laporan.pdf', laporanReceivedOn: opts.laporanOn, laporanReceivedAt: new Date(`${opts.laporanOn}T12:00:00+08:00`),
      magangScore: '80', ujianLaporanExaminerId: dosen, ujianLaporanScore: '80',
    }).where(eq(magang.id, id))
  }
  if ((await profileOf(opts.profileId)).status !== 'lulus') await setStatus(opts.profileId, 'lulus')
  const now = new Date()
  const [record] = await db
    .insert(wisudaRecords)
    .values({ studentProfileId: opts.profileId, lulusVia: opts.via ?? 'luluskan', feePaidAt: opts.feePaid || opts.outcome === 'hadir' ? now : null, batalReason: opts.batal ?? null, batalAt: opts.batal ? now : null })
    .returning()
  if (opts.roundId) {
    const tidakIkutReason = opts.tidakIkut ?? (opts.outcome === 'tidak_ikut' ? 'Tidak ikut' : null)
    await db.insert(wisudaEntries).values({ roundId: opts.roundId, studentProfileId: opts.profileId, joinedAt: now, tidakIkutReason, outcome: opts.outcome ?? null })
  }
  return record
}

/** Catat kehadiran dan tutup with everyone who can be Hadir marked Hadir (every Terdaftar student) */
export async function closeAllHadir(app: OpenAPIHono<AppEnv>, cookie: string, roundId: string): Promise<Response> {
  const sheet = await call(app, 'GET', `/api/graduation-rounds/${roundId}/attendance`, { cookie })
  if (sheet.status !== 200) return sheet
  const { rows } = (await sheet.json()) as { rows: { id: string; canAttend: boolean }[] }
  return call(app, 'POST', `/api/graduation-rounds/${roundId}/close`, { cookie, json: { hadir: rows.filter((r) => r.canAttend).map((r) => r.id) } })
}

/** Both nilai passed on the entry's latest magang, written straight to the database (its dosen pembimbing as penguji) */
export async function passNilai(profileId: string): Promise<void> {
  const [m] = await db.select({ id: magang.id, supervisorId: magang.supervisorId }).from(magang).where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1)
  await db.update(magang).set({ magangScore: '80', ujianLaporanExaminerId: m.supervisorId, ujianLaporanScore: '80' }).where(eq(magang.id, m.id))
}

/** A D3 entry's tugas akhir in and passed, written straight to the database: a document, a new dosen as penguji, nilai 80 */
export async function passTugasAkhir(profileId: string): Promise<void> {
  const examinerId = (await makeDosen()).id
  const values = { driveId: `drive-ta-${profileId}`, name: 'tugas-akhir.pdf', receivedOn: witaDate(new Date()), receivedAt: new Date(), examinerId, score: '80' }
  await db.insert(tugasAkhir).values({ studentProfileId: profileId, ...values }).onConflictDoUpdate({ target: tugasAkhir.studentProfileId, set: values })
}
