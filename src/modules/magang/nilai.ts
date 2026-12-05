import { eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import type { DbOrTx } from '../../db/client.ts'
import { latestMagang, magang } from './schema.ts'

export const passed = (score: number | null): boolean => score !== null && score > 0

// 0 to 100, at most two decimals (numeric(5,2))
export const Score = z.number().min(0, 'Nilai paling kecil 0').max(100, 'Nilai paling besar 100')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, 'Nilai paling banyak dua angka di belakang koma')

/** The magang an entry counts: its own latest, or after Naik program the earlier entry's (latest_magang); null when none */
export async function countedMagang(tx: DbOrTx, profileId: string) {
  const [m] = await tx.select({ row: magang }).from(latestMagang).innerJoin(magang, eq(magang.id, latestMagang.magangId)).where(eq(latestMagang.studentProfileId, profileId))
  return m?.row ?? null
}

export const SCORE_MESSAGE = 'Nilai harus angka 0 sampai 100, paling banyak dua angka di belakang koma'
// A comma is read as the decimal point, as staff type it in Excel ("54,5")
export const ScoreCell = z.string().trim().transform((v) => Number(v.replace(',', '.')))
  .refine((v) => Number.isFinite(v) && v >= 0 && v <= 100 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, SCORE_MESSAGE).optional()
