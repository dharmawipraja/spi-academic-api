import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'

// The exams, the SQL of their average and the nilai schemas, apart from grades.ts so state.ts, invariants.ts and the
// student schema (students/service.ts, at module load) can read them without importing the students module back
export const EXAMS = ['ujian_laporan', 'tugas_akhir'] as const
export type Exam = (typeof EXAMS)[number]
export const GRADER_ROLES = ['pembimbing', 'penguji_1', 'penguji_2'] as const
export type GraderRole = (typeof GRADER_ROLES)[number]

// SPI's forms (spec 2026-12-06-template-spi §1): the pembimbing grades three aspects, each penguji five
export const PEMBIMBING_ASPECTS = ['format', 'bimbingan', 'ketepatan'] as const
const PENGUJI_ASPECTS = ['pendahuluan', 'teori', 'pembahasan', 'presentasi', 'materi'] as const
export type PembimbingAspect = (typeof PEMBIMBING_ASPECTS)[number]
export type PengujiAspect = (typeof PENGUJI_ASPECTS)[number]
export type Aspect = PembimbingAspect | PengujiAspect
export const ASPECTS: readonly Aspect[] = [...PEMBIMBING_ASPECTS, ...PENGUJI_ASPECTS]
export const ASPECT_LABELS: Record<Aspect, string> = {
  format: 'Kesesuaian format', bimbingan: 'Keaktifan bimbingan', ketepatan: 'Ketepatan waktu',
  pendahuluan: 'Pendahuluan', teori: 'Konsep dan landasan teori', pembahasan: 'Pembahasan, kesimpulan & saran', presentasi: 'Cara presentasi', materi: 'Penguasaan materi',
}
export const aspectsOf = (role: GraderRole): readonly Aspect[] => (role === 'pembimbing' ? PEMBIMBING_ASPECTS : PENGUJI_ASPECTS)

const cap = (a: Aspect) => a.charAt(0).toUpperCase() + a.slice(1)
export const aspectScoreKey = (a: Aspect) => `score${cap(a)}` as `score${Capitalize<Aspect>}`
export const aspectWeightKey = (a: Aspect) => `weight${cap(a)}` as `weight${Capitalize<Aspect>}`

// The same for both exams, frozen on the exam at its first saved aspect (magang / tugas_akhir weight_* columns)
export const EXAM_WEIGHTS: { pembimbing: Record<PembimbingAspect, number>; penguji: Record<PengujiAspect, number> } = {
  pembimbing: { format: 40, bimbingan: 30, ketepatan: 30 },
  penguji: { pendahuluan: 20, teori: 20, pembahasan: 20, presentasi: 20, materi: 20 },
}
const ASPECT_WEIGHTS: Record<Aspect, number> = { ...EXAM_WEIGHTS.pembimbing, ...EXAM_WEIGHTS.penguji }
/** The eight weight columns as the first saved aspect sets them */
export const FROZEN_WEIGHTS = Object.fromEntries(ASPECTS.map((a) => [aspectWeightKey(a), ASPECT_WEIGHTS[a]])) as Record<`weight${Capitalize<Aspect>}`, number>

// An object over the eight aspects, each optional: a grader's own carry only their role's
const aspectObject = <T extends z.ZodType>(t: T) => z.object(Object.fromEntries(ASPECTS.map((a) => [a, t.optional()])) as Record<Aspect, z.ZodOptional<T>>)
const numbers = <K extends string>(keys: readonly K[]) => z.object(Object.fromEntries(keys.map((k) => [k, z.number()])) as Record<K, z.ZodNumber>)
export const Grader = z.object({
  role: z.enum(GRADER_ROLES),
  dosen: z.object({ id: z.string(), name: z.string() }).nullable(),
  scores: aspectObject(z.number().nullable()),
  result: z.number().nullable(),
}).openapi('Grader')
export type Grader = z.infer<typeof Grader>
// A dosen's own weights: their role's aspects only
export const RoleWeights = aspectObject(z.number())
export type RoleWeights = z.infer<typeof RoleWeights>

export const ExamNilai = z.object({
  weights: z.object({ pembimbing: numbers(PEMBIMBING_ASPECTS), penguji: numbers(PENGUJI_ASPECTS) }),
  graders: z.array(Grader),
  average: z.number().nullable(),
  done: z.number(),
}).openapi('ExamNilai')
export type ExamNilai = z.infer<typeof ExamNilai>

// z.union, not .nullable(): a nullable registered schema loses its null in the OpenAPI output
// ujianLaporanLocked: why the nilai ujian laporan magang can't change on this entry (NILAI_TERKUNCI), or null
export const StudentNilai = z.object({ ujianLaporan: z.union([ExamNilai, z.null()]), ujianLaporanLocked: z.string().nullable(), tugasAkhir: z.union([ExamNilai, z.null()]) }).openapi('StudentNilai')
export type StudentNilai = z.infer<typeof StudentNilai>

const TARGET: Record<Exam, { table: string; fk: string }> = { ujian_laporan: { table: 'magang', fk: 'magang_id' }, tugas_akhir: { table: 'tugas_akhir', fk: 'tugas_akhir_id' } }

type Col = (a: Aspect) => SQLWrapper
const anyEmpty = (aspects: readonly Aspect[], s: Col) => sql.join(aspects.map((a) => sql`${s(a)} is null`), sql` or `)
// The 'pembimbing' literal inline: these run inside grouped queries (below)
const byRole = <T>(role: SQLWrapper, f: (aspects: readonly Aspect[]) => SQL): SQL<T> => sql<T>`case ${role} when 'pembimbing' then ${f(PEMBIMBING_ASPECTS)} else ${f(PENGUJI_ASPECTS)} end`
/** One grader's result: Σ score × weight / 100 over their role's aspects, rounded to 2 decimals; null while one is empty, as SQL arithmetic with a null is */
export const graderResultSql = (role: SQLWrapper, s: Col, w: Col) =>
  byRole<string | null>(role, (aspects) => sql`round((${sql.join(aspects.map((a) => sql`${s(a)} * ${w(a)}`), sql` + `)}) / 100.0, 2)`)
/** Whether one of the grader's role's aspects is still empty */
export const graderMissingSql = (role: SQLWrapper, s: Col) => byRole<boolean>(role, (aspects) => sql`(${anyEmpty(aspects, s)})`)

// The weights are the exam's frozen columns, else EXAM_WEIGHTS (both through coalesce: the columns are all null or all set)
// Literals inline, not bound: nilaiStateSql is grouped on (the Nilai facet), and a bound value would break the GROUP BY
const weightSql = (a: Aspect) => sql`coalesce(p.${sql.raw(`weight_${a}`)}, ${sql.raw(String(ASPECT_WEIGHTS[a]))})`

// One row per saved grader of the exam with its result
const resultsSql = (exam: Exam, targetId: SQLWrapper): SQL => {
  const t = TARGET[exam]
  return sql`select ${graderResultSql(sql.raw('eg.role'), (a) => sql.raw(`eg.score_${a}`), weightSql)} as result
    from exam_grades eg join ${sql.raw(t.table)} p on p.id = eg.${sql.raw(t.fk)} where eg.exam = ${sql.raw(`'${exam}'`)} and eg.${sql.raw(t.fk)} = ${targetId}`
}

/** The exam's nilai: mean of the three results rounded to 2 decimals, only when all three exist (null otherwise) */
export const examAverageSql = (exam: Exam, targetId: SQLWrapper): SQL<string | null> =>
  sql`(select case when count(result) = 3 then round(avg(result), 2) end from (${resultsSql(exam, targetId)}) r)`

/** How many of the three results exist (0 to 3) */
export const examDoneSql = (exam: Exam, targetId: SQLWrapper): SQL<number> =>
  sql`(select count(result)::int from (${resultsSql(exam, targetId)}) r)`
