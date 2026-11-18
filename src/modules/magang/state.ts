import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { currentPeriods } from '../students/schema.ts'
import { latestMagang } from './schema.ts'

// The Magang page's lists, worked out from the latest magang and the current period: Belum magang (In house with no
// magang, or the latest ended Berhenti), Sedang magang (Training) and Menunggu laporan (In house, the latest ended Kembali)
export const MAGANG_STATES = ['belum', 'sedang', 'menunggu_laporan'] as const
export const MagangState = z.enum(MAGANG_STATES).openapi('MagangState')
export type MagangState = z.infer<typeof MagangState>

// The last magang step Urungkan can undo: Urungkan mulai magang, pindah, kembali or berhenti
export const MagangUndoStep = z.enum(['mulai', 'pindah', 'kembali', 'berhenti']).openapi('MagangUndoStep')
export type MagangUndoStep = z.infer<typeof MagangUndoStep>

// Only an In house or Training entry is in a list, so a Lulus or Naik program entry never shows. Literals are inline
// because a bound value would break a GROUP BY on it (as wisudaStatusSql). The query joins currentPeriods and latestMagang (filter.ts).
export const magangStateSql: SQL<string | null> = sql<string | null>`case ${currentPeriods.status}
  when 'training' then 'sedang'
  when 'in_house' then case when ${latestMagang.endedAs} = 'kembali' then 'menunggu_laporan' else 'belum' end end`
