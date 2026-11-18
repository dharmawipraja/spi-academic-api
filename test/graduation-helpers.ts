import { db } from '../src/db/client.ts'
import { graduationCandidates, graduationRounds } from '../src/modules/graduation/schema.ts'
import type { CandidateState, LulusVia } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { profileOf, setStatus } from './helpers.ts'

// A round written straight to the database, open unless `closed`
export async function makeRound(over: Partial<RoundInput> & { closed?: boolean } = {}) {
  const { closed, ceremonyAt, ...rest } = over
  const [round] = await db
    .insert(graduationRounds)
    .values({ name: 'Gelombang 1 · 2027', registrationClosesOn: '2027-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123', ...rest, ceremonyAt: ceremonyAt ? new Date(ceremonyAt) : null, closedAt: closed ? new Date() : null })
    .returning()
  return round
}

// A wisuda record written straight to the database (no laporan on a magang: tests that need one upload it), made by
// Luluskan unless `via` says otherwise
export async function makeCandidate(opts: { profileId: string; roundId?: string | null; status?: CandidateState; feePaid?: boolean; reason?: string; via?: LulusVia }) {
  if ((await profileOf(opts.profileId)).status !== 'lulus') await setStatus(opts.profileId, 'lulus')
  const [candidate] = await db
    .insert(graduationCandidates)
    .values({
      studentProfileId: opts.profileId,
      lulusVia: opts.via ?? 'luluskan',
      // Wisuda is only ever set with the fee ticked (a database check), so those two states carry the tick
      feePaidAt: opts.feePaid || opts.status === 'wisuda' || opts.status === 'sudah_diwisuda' ? new Date() : null,
      roundId: opts.roundId ?? null,
      status: opts.status ?? 'calon',
      reason: opts.reason ?? null,
    })
    .returning()
  return candidate
}
