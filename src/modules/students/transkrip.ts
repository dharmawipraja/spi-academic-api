import { eq, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { letterGrade, roundHalfUp } from '../../lib/letter-grade.ts'
import { PROGRAM_STRUCTURE } from '../../types.ts'
import { examAveragesOf } from '../magang/grades.ts'
import { kurikulumNotTakenSql, latestCourseNilai, priorGradesSql } from '../offerings/nilai-math.ts'
import { studentProfiles } from './schema.ts'

// The transkrip rows (spec 2026-12-06-template-spi §2): one computation for the transkrip document and the student page

export const TranskripRow = z.object({
  no: z.number().int(),
  nameIndonesian: z.string().nullable(),
  name: z.string(),
  kredit: z.number(),
  angka: z.number(),
  letter: z.string(),
  kn: z.number(),
  source: z.enum(['kuliah', 'sebelum_sistem', 'magang', 'tugas_akhir']),
}).openapi('TranskripRow')
export type TranskripRow = z.infer<typeof TranskripRow>

export const Transkrip = z.object({
  rows: z.array(TranskripRow),
  totalKredit: z.number(),
  totalKn: z.number(),
  ipk: z.number().nullable(),
  missing: z.number().int(),
  // Nilai of 0, not passed (Lulus needs every nilai above 0): left out of the rows and totals like a missing one
  failed: z.number().int(),
  // Of missing: the kurikulum mata kuliah of a semester the chain never attended here, with no nilai sebelum sistem, by
  // semester then code, so the student page can say which to import (SAK-70)
  notTaken: z.array(z.object({ code: z.string(), name: z.string(), semester: z.number().int() })),
}).openapi('Transkrip')
export type Transkrip = z.infer<typeof Transkrip>

/** TOTAL and IPK: Σ Kredit, Σ K.N, and Σ K.N ÷ Σ Kredit rounded half-up to 2 decimals (null with no rows) */
export function totals(rows: { kredit: number; kn: number }[]): { totalKredit: number; totalKn: number; ipk: number | null } {
  const totalKredit = rows.reduce((s, r) => s + r.kredit, 0)
  const totalKn = rows.reduce((s, r) => s + r.kn, 0)
  return { totalKredit, totalKn, ipk: totalKredit ? roundHalfUp(totalKn / totalKredit, 2) : null }
}

type Line = { nameIndonesian: string | null; name: string; kredit: number; nilai: number; source: TranskripRow['source'] }
// A mata kuliah's line sorts by semester, then code; the exams follow them
type CourseLine = Line & { semester: number; code: string }

/**
 * The entry's transkrip: every mata kuliah of its chain with a final (latestCourseNilai) and every nilai sebelum sistem of
 * a course whose counted class row has none (the latest entry's when several have one), by semester then code; then the
 * magang (nilai ujian laporan magang, magangSks), then for a D3 the tugas akhir (tugasAkhirSks). A class row without a final
 * that no nilai sebelum sistem covers, a kurikulum course of a semester the chain never attended here with none either
 * (kurikulumNotTakenSql, SAK-70), and an exam with no average, count in `missing` and are left out of rows and totals.
 * A nilai of 0 is not passed: it is no B-, and counts in `failed`, out of the rows and totals too (decision by
 * dharmawipraja, 2026-12-11).
 */
export async function transkripOf(tx: DbOrTx, profileId: string): Promise<Transkrip> {
  const [entry] = await tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, profileId))
  if (!entry) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
  const ids = sql`select ${profileId}::uuid`
  const kuliah = [...await tx.execute<{ code: string; name: string; name_indonesian: string | null; final: string | null; sks: number; semester: number }>(sql`
    select x.code, x.name, c.name_indonesian, x.final, x.sks, x.semester from (${latestCourseNilai(ids)}) x join courses c on c.code = x.code`)]
  const prior = [...await tx.execute<{ code: string; name: string; name_indonesian: string | null; sks: number; semester: number; score: string }>(sql`
    select distinct on (course_id) code, name, name_indonesian, sks, semester, score from (${priorGradesSql(ids)}) g order by course_id, depth`)]

  const graded = new Set(kuliah.filter((k) => k.final !== null).map((k) => k.code))
  const covered = new Set(prior.map((p) => p.code))
  // A kurikulum course of a semester the chain never attended here, with no nilai sebelum sistem, is missing too (SAK-70)
  const notTaken = [...await tx.execute<{ code: string; name: string; semester: number }>(sql`
    select c.code, c.name, x.semester from (${kurikulumNotTakenSql(sql`${profileId}::uuid`)}) x join courses c on c.id = x.course_id order by x.semester, c.code`)]
    .map((r) => ({ code: r.code, name: r.name, semester: r.semester }))
  let missing = kuliah.filter((k) => k.final === null && !covered.has(k.code)).length + notTaken.length
  const lines: Line[] = [
    ...kuliah.filter((k) => k.final !== null).map((k): CourseLine => ({ semester: k.semester, code: k.code, nameIndonesian: k.name_indonesian, name: k.name, kredit: k.sks, nilai: Number(k.final), source: 'kuliah' })),
    ...prior.filter((p) => !graded.has(p.code)).map((p): CourseLine => ({ semester: p.semester, code: p.code, nameIndonesian: p.name_indonesian, name: p.name, kredit: p.sks, nilai: Number(p.score), source: 'sebelum_sistem' })),
  ].sort((a, b) => a.semester - b.semester || a.code.localeCompare(b.code))

  const { magangSks, tugasAkhirSks } = PROGRAM_STRUCTURE[entry.level]
  const { ujianLaporan, tugasAkhir } = await examAveragesOf(tx, profileId)
  const exams: (Omit<Line, 'nilai'> & { nilai: number | null })[] = [{ nilai: ujianLaporan, kredit: magangSks, source: 'magang', nameIndonesian: 'Praktek Kerja Lapangan', name: 'On The Job Training' }]
  if (tugasAkhirSks !== null) exams.push({ nilai: tugasAkhir, kredit: tugasAkhirSks, source: 'tugas_akhir', nameIndonesian: 'Tugas Akhir', name: 'Final Paper' })
  // An exam not there yet (no counted magang, no tugas akhir row) is missing like one with no average
  for (const { nilai, ...e } of exams) {
    if (nilai === null) missing++
    else lines.push({ ...e, nilai })
  }

  const passed = lines.filter((l) => l.nilai > 0)
  const rows = passed.map(({ nilai, kredit, nameIndonesian, name, source }, i): TranskripRow => {
    const { angka, letter, points } = letterGrade(nilai)
    return { no: i + 1, nameIndonesian, name, kredit, angka, letter, kn: kredit * points, source }
  })
  return { rows, ...totals(rows), missing, failed: lines.length - passed.length, notTaken }
}
