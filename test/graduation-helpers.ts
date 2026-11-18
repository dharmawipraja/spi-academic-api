import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { graduationCandidates, graduationRounds } from '../src/modules/graduation/schema.ts'
import type { CandidateState } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { profileOf, setStatus } from './helpers.ts'

// A round written straight to the database, open unless `closed`
export async function makeRound(over: Partial<RoundInput> & { closed?: boolean } = {}) {
  const { closed, ceremonyAt, ...rest } = over
  const [round] = await db
    .insert(graduationRounds)
    .values({ name: 'Gelombang 1 · 2027', paymentDeadline: '2027-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123', ...rest, ceremonyAt: ceremonyAt ? new Date(ceremonyAt) : null, closedAt: closed ? new Date() : null })
    .returning()
  return round
}

// A wisuda candidate written straight to the database; its laporan is a made-up Drive file id
export async function makeCandidate(opts: { profileId: string; roundId?: string | null; status?: CandidateState; feePaid?: boolean; reason?: string }) {
  const [profile] = await db.select({ userId: students.userId }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, opts.profileId))
  if ((await profileOf(opts.profileId)).status !== 'lulus') await setStatus(opts.profileId, 'lulus')
  const [candidate] = await db
    .insert(graduationCandidates)
    .values({
      studentProfileId: opts.profileId,
      laporanDriveId: `drive-${randomUUID()}`,
      laporanName: 'laporan.pdf',
      laporanUploadedAt: new Date(),
      laporanUploadedById: profile.userId,
      // Wisuda is only ever set with the fee ticked (a database check), so those two states carry the tick
      feePaidAt: opts.feePaid || opts.status === 'wisuda' || opts.status === 'sudah_diwisuda' ? new Date() : null,
      roundId: opts.roundId ?? null,
      status: opts.status ?? 'calon',
      reason: opts.reason ?? null,
    })
    .returning()
  return candidate
}
