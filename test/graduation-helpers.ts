import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import type { LulusVia } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { magang } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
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
    const id = await insertMagang(db, { profileId: opts.profileId, supervisorId: (await makeDosen()).id, partnerId: (await makePartner(`Hotel ${randomUUID().slice(0, 8)}`)).id, startedOn: opts.laporanOn, endedOn: opts.laporanOn, endedAs: 'kembali' })
    await db.update(magang).set({ laporanDriveId: `drive-${id}`, laporanName: 'laporan.pdf', laporanReceivedOn: opts.laporanOn, laporanReceivedAt: new Date(`${opts.laporanOn}T12:00:00+08:00`) }).where(eq(magang.id, id))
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
