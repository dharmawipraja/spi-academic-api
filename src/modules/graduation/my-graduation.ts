import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { IsoDay, IsoInstant } from '../../lib/openapi.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import { latestMagang } from '../magang/schema.ts'
import { hasLaterEntry } from '../students/filter.ts'
import { currentPeriods, studentProfiles, studentStatusEnum, students } from '../students/schema.ts'
import { levelEnum } from '../jurusan/schema.ts'
import { graduationRounds, wisudaRecords } from './schema.ts'
import { WaitingBecause, WisudaWord, tuitionLunas, wisudaStatus } from './words.ts'

// lulusOn: the day the Lulus period began. laporanReceivedOn: the WITA day the laporan came in. sisa: what is left of
// biaya kuliah while it isn't lunas (null when kasir has no Total bayar). lunas: biaya kuliah is lunas, as the staff screens
// judge it (tuitionLunas), so the card never marks it done when it isn't (SAK-42). word: null before Lulus, while the laporan waits
// for lunas. reason: the Tidak ikut reason (null for Batal wisuda: staff's reason isn't shown to the student). round: the open gelombang the student is in,
// or for Sudah diwisuda the closed one they were diwisuda in; null for a waiting or Batal student, whose last gelombang's
// Pendaftaran tutup and payment are over. lastRoundName: the latest closed gelombang they were in, for a waiting
// student's sentence (waitingBecause). feePaidOn: the WITA day of the fee tick. status: the entry's status now, so the card
// can say what holds a Cuti student's laporan back (Luluskan refuses them) before any word applies.
export const MyGraduation = z.object({
  status: z.enum(studentStatusEnum.enumValues),
  // A D3 also needs its nilai tugas akhir before Luluskan; the card's sentence says so (SAK-87)
  level: z.enum(levelEnum.enumValues),
  lulusOn: IsoDay.nullable(),
  laporanReceivedOn: IsoDay.nullable(),
  sisa: z.number().int().nullable(),
  lunas: z.boolean(),
  word: WisudaWord.nullable(),
  reason: z.string().nullable(),
  waitingBecause: WaitingBecause.nullable(),
  lastRoundName: z.string().nullable(),
  round: z.object({
    name: z.string(),
    ceremonyAt: IsoInstant.nullable(),
    location: z.string().nullable(),
    registrationClosesOn: IsoDay,
    paymentInstructions: z.string(),
  }).nullable(),
  feePaidOn: IsoDay.nullable(),
}).openapi('MyGraduation')
export type MyGraduation = z.infer<typeof MyGraduation>

/**
 * The signed-in student's wisuda for the portal card (spec 2026-11-18 §6.7), from the same word the staff screens read:
 * null only before any laporan (a Cuti student's laporan still shows). With several programs (D1, then D2), one not yet diwisuda comes first, then the newest.
 * No file ids: the laporan stays with Staf Akademik.
 */
export async function myGraduation(userId: string): Promise<MyGraduation | null> {
  const [row] = await db
    .select({
      status: currentPeriods.status,
      level: studentProfiles.level,
      since: currentPeriods.since,
      laporanReceivedOn: latestMagang.laporanReceivedOn,
      totalFee: students.totalFee,
      outstandingBalance: students.outstandingBalance,
      hasLaterProgram: hasLaterEntry,
      lunasConfirmedAt: studentProfiles.lunasConfirmedAt,
      word: wisudaStatus.word,
      waitingBecause: wisudaStatus.waitingBecause,
      lastRoundName: wisudaStatus.lastRoundName,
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
    .leftJoin(graduationRounds, eq(graduationRounds.id, sql`coalesce(${wisudaStatus.roundId}, case when ${wisudaStatus.word} = 'sudah_diwisuda' then ${wisudaStatus.lastRoundId} end)`))
    // Lulus (a wisuda record), or its last document in (a D3's tugas akhir, else the laporan), waiting for lunas while In
    // house or on Cuti. Not a D3 that only carries its D2 laporan, nor an entry that left (audit 2026-12-09). A pending
    // wisuda comes before a later program still studying, then the newest.
    .where(and(eq(students.userId, userId), or(isNotNull(wisudaStatus.recordId), and(inArray(currentPeriods.status, ['in_house', 'cuti']), isNotNull(latestMagang.finalReceivedOn)))))
    .orderBy(sql`coalesce(${wisudaStatus.word} = 'sudah_diwisuda', false)`, sql`${wisudaStatus.recordId} is null`, desc(studentProfiles.createdAt))
    .limit(1)
  if (!row) return null
  const { round } = row
  return {
    status: row.status,
    level: row.level,
    lulusOn: row.status === 'lulus' ? row.since : null,
    laporanReceivedOn: row.laporanReceivedOn,
    sisa: tuitionLunas(row) ? null : row.outstandingBalance,
    lunas: tuitionLunas(row),
    word: row.word,
    // The Batal reason is staff's note; the student's sentence carries none
    reason: row.word === 'batal' ? null : row.tidakIkutReason,
    waitingBecause: row.waitingBecause,
    lastRoundName: row.lastRoundName,
    round: round ? { ...round, ceremonyAt: round.ceremonyAt?.toISOString() ?? null } : null,
    feePaidOn: row.feePaidAt ? witaDate(row.feePaidAt) : null,
  }
}
