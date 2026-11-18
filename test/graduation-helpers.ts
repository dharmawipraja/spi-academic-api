import { db } from '../src/db/client.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import type { LulusVia } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { profileOf, setStatus } from './helpers.ts'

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
 * A wisuda record written straight to the database as facts (no laporan on a magang: tests that need one upload it),
 * made by Luluskan unless `via` says otherwise. With `roundId`, its entry there: Tidak ikut with `tidakIkut`, and in a
 * closed gelombang the `outcome` it ended as (Hadir carries the fee tick, as closing requires). `batal` is Batal wisuda.
 */
export async function makeCandidate(opts: {
  profileId: string; roundId?: string | null; feePaid?: boolean; tidakIkut?: string; outcome?: 'hadir' | 'tidak_hadir' | 'tidak_ikut'; batal?: string; via?: LulusVia
}) {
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
