import { and, desc, eq, ne, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { students } from '../students/schema.ts'
import { selectCandidates, toCandidate } from './candidates.ts'
import { graduationCandidates, graduationRounds } from './schema.ts'
import { GraduationStatus } from './status.ts'

export const MyGraduation = z.object({
  status: GraduationStatus,
  reason: z.string().nullable(),
  // The WITA day the laporan came in, from the latest magang
  laporanReceivedOn: z.string().nullable(),
  tuition: z.object({ totalFee: z.number().int().nullable(), outstandingBalance: z.number().int().nullable(), lunas: z.boolean() }),
  feePaid: z.boolean(),
  round: z.object({
    name: z.string(),
    registrationClosesOn: z.string(),
    paymentInstructions: z.string(),
    ceremonyAt: z.string().nullable(),
    location: z.string().nullable(),
  }).nullable(),
}).openapi('MyGraduation')
export type MyGraduation = z.infer<typeof MyGraduation>

/**
 * The signed-in student's wisuda for the portal card, or null before any laporan or once taken out of wisuda. With several programs (D1, then D2),
 * the one still under way comes first, then the most recent. No file ids: the laporan stays with Staf Akademik.
 */
export async function myGraduation(userId: string): Promise<MyGraduation | null> {
  const [row] = await selectCandidates()
    // Someone taken out of wisuda (a laporan for the wrong student, say) sees nothing
    .where(and(eq(students.userId, userId), ne(graduationCandidates.status, 'dikeluarkan')))
    .orderBy(sql`${graduationCandidates.status} = 'sudah_diwisuda'`, desc(graduationCandidates.createdAt))
    .limit(1)
  if (!row) return null
  const c = toCandidate(row)
  const [round] = row.c.roundId ? await db.select().from(graduationRounds).where(eq(graduationRounds.id, row.c.roundId)) : []
  return {
    status: c.status,
    reason: c.reason,
    laporanReceivedOn: c.laporan?.receivedOn ?? null,
    tuition: c.tuition,
    feePaid: c.feePaidAt !== null,
    round: round
      ? { name: round.name, registrationClosesOn: round.registrationClosesOn, paymentInstructions: round.paymentInstructions, ceremonyAt: round.ceremonyAt?.toISOString() ?? null, location: round.location }
      : null,
  }
}
