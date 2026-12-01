import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { LEVELS, hasTugasAkhir } from '../../types.ts'
import { courseFinalFailedSql, courseFinalMissingSql, kurikulumMissingSql } from '../offerings/nilai-math.ts'
import { currentPeriods, studentProfiles } from '../students/schema.ts'
import { latestMagang } from './schema.ts'

// The Magang page's lists, worked out from the latest magang and the current period: Belum magang (In house with no
// magang, or the latest ended Berhenti), Sedang magang (Training), Menunggu laporan (In house, the latest ended Kembali)
// and menunggu_lunas, shown as Laporan diterima (as Menunggu laporan, with the laporan in: waiting for the nilai, biaya
// kuliah lunas and Luluskan), and tugas_akhir (SPI 2026-12-01: In house, the counted magang back with the laporan in, a
// level with a tugas akhir (D3) and no tugas akhir document yet; a penguji alone is no document)
export const MAGANG_STATES = ['belum', 'sedang', 'menunggu_laporan', 'tugas_akhir', 'menunggu_lunas'] as const
export const MagangState = z.enum(MAGANG_STATES).openapi('MagangState')
export type MagangState = z.infer<typeof MagangState>

// Where an In house student back from magang stands with the nilai Luluskan reads (the owner, 2026-11-28; mata kuliah
// 2026-11-29): one that can be given is still missing (belum: the nilai magang, the nilai ujian laporan magang once the
// laporan is in, or a mata kuliah's final), one is 0 (the pass mark is above 0) (gagal: Luluskan skips them, a failed nilai magang
// means Mulai magang again), or every one given so far passed (lulus: all of them, once the laporan is in). The Nilai
// filter, its facet and the dashboard's siap diluluskan count read it; null for anyone else. A failed one counts first.
export const NILAI_STATES = ['belum', 'gagal', 'lulus'] as const
export const NilaiState = z.enum(NILAI_STATES).openapi('NilaiState')
export type NilaiState = z.infer<typeof NilaiState>
// The queries all join student_profiles, whose id and level these read; literals stay inline for GROUP BY
const hasTugasAkhirSql = sql`${studentProfiles.level} in (${sql.raw(LEVELS.filter(hasTugasAkhir).map((l) => `'${l}'`).join(', '))})`
const tugasAkhirScoreSql = sql`(select t.score from tugas_akhir t where t.student_profile_id = ${studentProfiles.id})`
const tugasAkhirDocumentSql = sql`exists (select 1 from tugas_akhir t where t.student_profile_id = ${studentProfiles.id} and t.drive_id is not null)`
export const nilaiStateSql: SQL<string | null> = sql<string | null>`case when ${currentPeriods.status} = 'in_house' and ${latestMagang.endedAs} = 'kembali' then
  (select case when m.magang_score <= 0 or m.tugas_akhir_score <= 0 or (${hasTugasAkhirSql} and ${tugasAkhirScoreSql} <= 0) or ${courseFinalFailedSql(currentPeriods.studentProfileId)} then 'gagal'
    when m.magang_score is null or (m.laporan_drive_id is not null and m.tugas_akhir_score is null)
    or (${hasTugasAkhirSql} and m.laporan_drive_id is not null and ${tugasAkhirScoreSql} is null)
    or ${kurikulumMissingSql(currentPeriods.studentProfileId)} or ${courseFinalMissingSql(currentPeriods.studentProfileId)} then 'belum'
    else 'lulus' end from magang m where m.id = ${latestMagang.magangId}) end`

// The last magang step Urungkan can undo: Urungkan mulai magang, pindah, kembali or berhenti
export const MagangUndoStep = z.enum(['mulai', 'pindah', 'kembali', 'berhenti']).openapi('MagangUndoStep')
export type MagangUndoStep = z.infer<typeof MagangUndoStep>

// Only an In house or Training entry is in a list, so a Lulus or Naik program entry never shows. Literals are inline
// because a bound value would break a GROUP BY on it. The query joins currentPeriods and latestMagang (filter.ts).
export const magangStateSql: SQL<string | null> = sql<string | null>`case ${currentPeriods.status}
  when 'training' then 'sedang'
  when 'in_house' then case when ${latestMagang.endedAs} is distinct from 'kembali' then 'belum'
    when ${latestMagang.laporanDriveId} is null then 'menunggu_laporan'
    when ${hasTugasAkhirSql} and not ${tugasAkhirDocumentSql} then 'tugas_akhir' else 'menunggu_lunas' end end`
