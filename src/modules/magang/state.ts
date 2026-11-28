import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { currentPeriods } from '../students/schema.ts'
import { NILAI_LULUS, latestMagang } from './schema.ts'

// The Magang page's lists, worked out from the latest magang and the current period: Belum magang (In house with no
// magang, or the latest ended Berhenti), Sedang magang (Training), Menunggu laporan (In house, the latest ended Kembali)
// and menunggu_lunas, shown as Laporan diterima (as Menunggu laporan, with the laporan in: waiting for the nilai, biaya
// kuliah lunas and Luluskan)
export const MAGANG_STATES = ['belum', 'sedang', 'menunggu_laporan', 'menunggu_lunas'] as const
export const MagangState = z.enum(MAGANG_STATES).openapi('MagangState')
export type MagangState = z.infer<typeof MagangState>

// Where an In house student back from magang stands with the nilai (the owner, 2026-11-28): one that can be given is
// still missing (belum: the nilai magang, or the nilai tugas akhir once the laporan is in), one is below NILAI_LULUS
// (gagal: Luluskan skips them, a failed nilai magang means Mulai magang again), or every one given so far passed
// (lulus: both, once the laporan is in). The Nilai filter and its facet read it; null for anyone else. A failed one counts first.
export const NILAI_STATES = ['belum', 'gagal', 'lulus'] as const
export const NilaiState = z.enum(NILAI_STATES).openapi('NilaiState')
export type NilaiState = z.infer<typeof NilaiState>
// The pass mark is inline (sql.raw of a constant), as GROUP BY needs, like the literals below
const pass = sql.raw(String(NILAI_LULUS))
export const nilaiStateSql: SQL<string | null> = sql<string | null>`case when ${currentPeriods.status} = 'in_house' and ${latestMagang.endedAs} = 'kembali' then
  (select case when m.magang_score < ${pass} or m.tugas_akhir_score < ${pass} then 'gagal'
    when m.magang_score is null or (m.laporan_drive_id is not null and m.tugas_akhir_score is null) then 'belum' else 'lulus' end from magang m where m.id = ${latestMagang.magangId}) end`

// The last magang step Urungkan can undo: Urungkan mulai magang, pindah, kembali or berhenti
export const MagangUndoStep = z.enum(['mulai', 'pindah', 'kembali', 'berhenti']).openapi('MagangUndoStep')
export type MagangUndoStep = z.infer<typeof MagangUndoStep>

// Only an In house or Training entry is in a list, so a Lulus or Naik program entry never shows. Literals are inline
// because a bound value would break a GROUP BY on it. The query joins currentPeriods and latestMagang (filter.ts).
export const magangStateSql: SQL<string | null> = sql<string | null>`case ${currentPeriods.status}
  when 'training' then 'sedang'
  when 'in_house' then case when ${latestMagang.endedAs} is distinct from 'kembali' then 'belum'
    when ${latestMagang.laporanDriveId} is null then 'menunggu_laporan' else 'menunggu_lunas' end end`
