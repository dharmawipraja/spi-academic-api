import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
import { DEFAULT_COURSE_WEIGHTS } from '../courses/schema.ts'
import { weightedFinal } from '../offerings/nilai-math.ts'
import type { Component } from '../offerings/nilai-math.ts'

// The exams, the SQL of their average and the nilai schemas, apart from grades.ts so state.ts, invariants.ts and the
// student schema (students/service.ts, at module load) can read them without importing the students module back
export const EXAMS = ['ujian_laporan', 'tugas_akhir'] as const
export type Exam = (typeof EXAMS)[number]
export const GRADER_ROLES = ['pembimbing', 'penguji_1', 'penguji_2'] as const
export type GraderRole = (typeof GRADER_ROLES)[number]

const Parts = z.object({ kehadiran: z.number().nullable(), tugas: z.number().nullable(), sikap: z.number().nullable(), praktik: z.number().nullable(), ujian: z.number().nullable() })
export const Grader = z.object({
  role: z.enum(GRADER_ROLES),
  dosen: z.object({ id: z.string(), name: z.string() }).nullable(),
  scores: Parts,
  result: z.number().nullable(),
}).openapi('Grader')
export type Grader = z.infer<typeof Grader>

export const ExamNilai = z.object({
  weights: z.object({ kehadiran: z.number(), tugas: z.number(), sikap: z.number(), praktik: z.number(), ujian: z.number() }),
  graders: z.array(Grader),
  average: z.number().nullable(),
  done: z.number(),
}).openapi('ExamNilai')
export type ExamNilai = z.infer<typeof ExamNilai>

// z.union, not .nullable(): a nullable registered schema loses its null in the OpenAPI output
export const StudentNilai = z.object({ ujianLaporan: z.union([ExamNilai, z.null()]), tugasAkhir: z.union([ExamNilai, z.null()]) }).openapi('StudentNilai')
export type StudentNilai = z.infer<typeof StudentNilai>

export type Weights = Record<Component, number>
// Each exam's weights, frozen on it at its first saved part (magang / tugas_akhir weight_* columns)
export const EXAM_WEIGHTS: Record<Exam, Weights> = {
  ujian_laporan: { ...DEFAULT_COURSE_WEIGHTS },
  tugas_akhir: { ...DEFAULT_COURSE_WEIGHTS },
}

const TARGET: Record<Exam, { table: string; fk: string }> = { ujian_laporan: { table: 'magang', fk: 'magang_id' }, tugas_akhir: { table: 'tugas_akhir', fk: 'tugas_akhir_id' } }

// The weights are the exam's frozen columns, else EXAM_WEIGHTS (both through coalesce: the columns are all null or all set)
// Literals inline, not bound: nilaiStateSql is grouped on (the Nilai facet), and a bound value would break the GROUP BY
const weightSql = (exam: Exam) => (c: Component) => sql`coalesce(p.${sql.raw(`weight_${c}`)}, ${sql.raw(String(EXAM_WEIGHTS[exam][c]))})`

// One row per saved grader of the exam with its result, by the mata kuliah formula
const resultsSql = (exam: Exam, targetId: SQLWrapper): SQL => {
  const t = TARGET[exam]
  return sql`select ${weightedFinal((c) => sql.raw(`eg.score_${c}`), weightSql(exam))} as result
    from exam_grades eg join ${sql.raw(t.table)} p on p.id = eg.${sql.raw(t.fk)} where eg.exam = ${sql.raw(`'${exam}'`)} and eg.${sql.raw(t.fk)} = ${targetId}`
}

/** The exam's nilai: mean of the three results rounded to 2 decimals, only when all three exist (null otherwise) */
export const examAverageSql = (exam: Exam, targetId: SQLWrapper): SQL<string | null> =>
  sql`(select case when count(result) = 3 then round(avg(result), 2) end from (${resultsSql(exam, targetId)}) r)`

/** How many of the three results exist (0 to 3) */
export const examDoneSql = (exam: Exam, targetId: SQLWrapper): SQL<number> =>
  sql`(select count(result)::int from (${resultsSql(exam, targetId)}) r)`
