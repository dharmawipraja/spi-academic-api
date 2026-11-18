import { and, desc, eq, isNotNull, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import { latestMagang } from '../magang/schema.ts'
import { hasLaterEntry } from '../students/filter.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { graduationRounds, wisudaRecords } from './schema.ts'
import { WaitingBecause, WisudaWord, tuitionLunas, wisudaStatus } from './words.ts'

// lulusOn: the day the Lulus period began. laporanReceivedOn: the WITA day the laporan came in. sisa: what is left of
// biaya kuliah while it isn't lunas (null when kasir has no Total bayar). word: null before Lulus, while the laporan waits
// for lunas. reason: the Tidak ikut or Batal wisuda reason the word is about. round: the open gelombang the student is in,
// else the latest closed one they were in (where they were diwisuda, or sat out). feePaidOn: the WITA day of the fee tick.
export const MyGraduation = z.object({
  lulusOn: z.string().nullable(),
  laporanReceivedOn: z.string().nullable(),
  sisa: z.number().int().nullable(),
  word: WisudaWord.nullable(),
  reason: z.string().nullable(),
  waitingBecause: WaitingBecause.nullable(),
  round: z.object({
    name: z.string(),
    ceremonyAt: z.string().nullable(),
    location: z.string().nullable(),
    registrationClosesOn: z.string(),
    paymentInstructions: z.string(),
  }).nullable(),
  feePaidOn: z.string().nullable(),
}).openapi('MyGraduation')
export type MyGraduation = z.infer<typeof MyGraduation>

/**
 * The signed-in student's wisuda for the portal card (spec 2026-11-18 §6.7), from the same word the staff screens read:
 * null only before any laporan. With several programs (D1, then D2), one not yet diwisuda comes first, then the newest.
 * No file ids: the laporan stays with Staf Akademik.
 */
export async function myGraduation(userId: string): Promise<MyGraduation | null> {
  const [row] = await db
    .select({
      status: currentPeriods.status,
      since: currentPeriods.since,
      laporanReceivedOn: latestMagang.laporanReceivedOn,
      totalFee: students.totalFee,
      outstandingBalance: students.outstandingBalance,
      hasLaterProgram: hasLaterEntry,
      word: wisudaStatus.word,
      waitingBecause: wisudaStatus.waitingBecause,
      tidakIkutReason: wisudaStatus.tidakIkutReason,
      feePaidAt: wisudaStatus.feePaidAt,
      batalReason: wisudaRecords.batalReason,
      round: {
        name: graduationRounds.name, ceremonyAt: graduationRounds.ceremonyAt, location: graduationRounds.location,
        registrationClosesOn: graduationRounds.registrationClosesOn, paymentInstructions: graduationRounds.paymentInstructions,
      },
    })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id))
    .leftJoin(wisudaRecords, eq(wisudaRecords.id, wisudaStatus.recordId))
    .leftJoin(graduationRounds, eq(graduationRounds.id, sql`coalesce(${wisudaStatus.roundId}, ${wisudaStatus.lastRoundId})`))
    // Lulus (a wisuda record), or In house with the laporan in, waiting for lunas
    .where(and(eq(students.userId, userId), or(isNotNull(wisudaStatus.recordId), and(eq(currentPeriods.status, 'in_house'), isNotNull(latestMagang.laporanDriveId)))))
    .orderBy(sql`coalesce(${wisudaStatus.word} = 'sudah_diwisuda', false)`, desc(studentProfiles.createdAt))
    .limit(1)
  if (!row) return null
  const { round } = row
  return {
    lulusOn: row.status === 'lulus' ? row.since : null,
    laporanReceivedOn: row.laporanReceivedOn,
    sisa: tuitionLunas(row) ? null : row.outstandingBalance,
    word: row.word,
    reason: row.word === 'batal' ? row.batalReason : row.tidakIkutReason,
    waitingBecause: row.waitingBecause,
    round: round ? { ...round, ceremonyAt: round.ceremonyAt?.toISOString() ?? null } : null,
    feePaidOn: row.feePaidAt ? witaDate(row.feePaidAt) : null,
  }
}
