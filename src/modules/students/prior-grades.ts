import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { createRoute, z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError, createRouter } from '../../lib/errors.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import { LEVELS, LEVEL_SEMESTERS } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { recordAudit } from '../audit/service.ts'
import { courses } from '../courses/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { ScoreCell } from '../magang/nilai.ts'
import { latestCourseNilai } from '../offerings/nilai-math.ts'
import { lockedByLulus } from '../offerings/nilai.ts'
import { priorCourseGrades, studentProfiles, students } from './schema.ts'

// Nilai sebelum sistem (spec 2026-12-06-template-spi §6): one row per program entry and mata kuliah, from Excel. Found by
// NIM and Program, as the nilai import does. A row for an entry and course already there updates it.

/**
 * For each entry id `profileIds` selects (a one-column uuid subquery, like latestCourseNilai's `roots`): the nilai sebelum
 * sistem of that entry and of its earlier entries (previous_profile_id, followed back), one row per (entry, course), so a
 * course can come twice across one chain. Columns, which the transkrip (Task 6) relies on:
 * root (the asked entry id), id (the row), student_profile_id (the entry it is on), depth (int: 0 the asked entry, 1 the one
 * it continued from, and so on, as in latestCourseNilai; the lowest depth of a course is its latest entry's row), course_id,
 * code, name, name_indonesian, semester (int), sks (int), score (numeric, a string in JS).
 */
export const priorGradesSql = (profileIds: SQL): SQL => sql`
  with recursive chain(root, id, depth) as (
    select r.id, r.id, 0 from (${profileIds}) r(id)
    union all
    select chain.root, p.previous_profile_id, chain.depth + 1 from chain join ${studentProfiles} p on p.id = chain.id where p.previous_profile_id is not null
  )
  select chain.root, g.id, g.student_profile_id, chain.depth, g.course_id, c.code, c.name, c.name_indonesian, g.semester, g.sks, g.score
  from chain join ${priorCourseGrades} g on g.student_profile_id = chain.id join ${courses} c on c.id = g.course_id`

export const PRIOR_GRADE_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '1003.24.09.2024', text: true },
  { key: 'level', header: 'Program', example: 'D3', options: LEVELS.map((l) => l.toUpperCase()) },
  { key: 'code', header: 'Kode mata kuliah', example: 'MK01', text: true },
  { key: 'semester', header: 'Semester', example: '1', note: 'Semester mata kuliah ini: 1 sampai 2 untuk D1, 4 untuk D2, 6 untuk D3.' },
  { key: 'score', header: 'Nilai', example: '82.5', note: 'Di atas 0 sampai 100, paling banyak dua angka di belakang koma.' },
]
const header = (key: string) => PRIOR_GRADE_COLUMNS.find((c) => c.key === key)!.header

const PriorGradeRow = z.object({
  nim: z.string().trim().min(1),
  level: z.string().trim().toLowerCase().pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3')),
  code: z.string().trim().min(1).transform((v) => v.toUpperCase()),
  semester: z.coerce.number('Semester harus angka').int('Semester harus angka bulat').min(1, 'Semester paling kecil 1'),
  // Every nilai on a Lulus program is above 0, so a 0 would print as B-
  score: ScoreCell.unwrap().refine((v) => v !== 0, 'Nilai harus di atas 0.'),
})

export const PriorGrades = z.object({
  items: z.array(z.object({ id: z.string(), code: z.string(), name: z.string(), nameIndonesian: z.string().nullable(), semester: z.number().int(), sks: z.number().int(), score: z.number() })),
}).openapi('PriorGrades')
export type PriorGrades = z.infer<typeof PriorGrades>

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const locked = (nim: string, level: Level) =>
  new AppError(409, 'NILAI_TERKUNCI', `${nim} sudah Lulus, jadi nilai ${level.toUpperCase()}-nya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.`)

// The entries locked like applyGrade's: after the rounds lock, so a Luluskan beside it waits or has finished
const lockEntries = (tx: DbOrTx, ids: string[]) =>
  tx.select({ id: studentProfiles.id }).from(studentProfiles).where(inArray(studentProfiles.id, ids)).orderBy(asc(studentProfiles.id)).for('no key update')

/**
 * Impor nilai sebelum sistem: every row checked, then all go in or none, as one audit row. Refused per row: an unknown
 * NIM+Program or course, a semester past the program's, a course with a nilai in a kelas kuliah of the entry's chain (that
 * one wins); the whole file when an entry, or a later one of its chain, is Lulus (NILAI_TERKUNCI).
 */
export async function importPriorGrades(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, PRIOR_GRADE_COLUMNS, PriorGradeRow)
  const extra: ImportError[] = []
  const nims = [...new Set(valid.map((v) => v.data.nim.toUpperCase()))]
  const entries = nims.length
    ? await db.select({ id: studentProfiles.id, nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(inArray(sql`upper(${students.nim})`, nims))
    : []
  const entryOf = new Map(entries.map((e) => [`${e.nim.toUpperCase()}|${e.level}`, e]))
  const codes = [...new Set(valid.map((v) => v.data.code))]
  const found = codes.length ? await db.select({ id: courses.id, code: courses.code, sks: courses.sks }).from(courses).where(inArray(courses.code, codes)) : []
  const courseOf = new Map(found.map((c) => [c.code, c]))
  const seen = new Set<string>()
  const planned: { row: number; entry: (typeof entries)[number]; course: (typeof found)[number]; semester: number; score: number }[] = []
  for (const { row, data } of valid) {
    const key = `${data.nim.toUpperCase()}|${data.level}|${data.code}`
    if (seen.has(key)) extra.push({ row, column: header('nim'), message: `NIM ${data.nim} ${data.level.toUpperCase()} ${data.code} muncul lebih dari sekali` })
    seen.add(key)
    const entry = entryOf.get(`${data.nim.toUpperCase()}|${data.level}`)
    const course = courseOf.get(data.code)
    if (!entry) extra.push({ row, column: header('nim'), message: `Tidak ada mahasiswa ${data.nim} di program ${data.level.toUpperCase()}` })
    if (!course) extra.push({ row, column: header('code'), message: `Tidak ada mata kuliah dengan kode ${data.code}` })
    if (data.semester > LEVEL_SEMESTERS[data.level]) extra.push({ row, column: header('semester'), message: `Program ${data.level.toUpperCase()} hanya sampai semester ${LEVEL_SEMESTERS[data.level]}` })
    if (entry && course) planned.push({ row, entry, course, semester: data.semester, score: data.score })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], PRIOR_GRADE_COLUMNS)

  const ids = [...new Set(planned.map((p) => p.entry.id))]
  const rollback = new Error('dry run')
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      await lockEntries(tx, ids)
      const lulus = await lockedByLulus(tx, ids)
      const first = planned.find((p) => lulus.has(p.entry.id))
      if (first) throw locked(first.entry.nim, first.entry.level)
      // A kelas kuliah nilai of the chain wins on the transkrip; a class row with no final yet doesn't count
      const graded = ids.length ? await tx.execute<{ root: string; code: string }>(sql`
        select root, code from (${latestCourseNilai(sql`select ${studentProfiles.id} from ${studentProfiles} where ${inArray(studentProfiles.id, ids)}`)}) x where final is not null`) : []
      const has = new Set([...graded].map((g) => `${g.root}|${g.code}`))
      const refused = planned.filter((p) => has.has(`${p.entry.id}|${p.course.code}`))
      if (refused.length) throw importFailed(refused.map((p) => ({ row: p.row, column: header('code'), message: 'Mata kuliah ini sudah punya nilai di sistem' })), PRIOR_GRADE_COLUMNS)
      if (planned.length) {
        await tx.insert(priorCourseGrades)
          .values(planned.map((p) => ({ studentProfileId: p.entry.id, courseId: p.course.id, semester: p.semester, sks: p.course.sks, score: p.score.toString(), createdById: actor.id })))
          .onConflictDoUpdate({
            target: [priorCourseGrades.studentProfileId, priorCourseGrades.courseId],
            set: { semester: sql`excluded.semester`, sks: sql`excluded.sks`, score: sql`excluded.score`, updatedAt: sql`now()` },
          })
      }
      await recordAudit({
        actorId: actor.id, action: 'student.prior_grades_imported', entityType: 'student',
        after: { imported: planned.length, rows: planned.map((p) => ({ studentProfileId: p.entry.id, code: p.course.code, semester: p.semester, score: p.score })) }, ip: actor.ip,
      }, tx)
      if (dryRun) throw rollback
    })
  } catch (err) {
    // A race on a key or the entry FK is IMPORT_CONFLICT (importRoutes)
    if (err !== rollback) throw err
  }
  return { imported: planned.length }
}

/** The entry's nilai sebelum sistem and its earlier entries', as the transkrip counts them, by semester then code */
export async function listPriorGrades(id: string, tx: DbOrTx = db): Promise<PriorGrades> {
  const [entry] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, id))
  if (!entry) throw studentNotFound()
  const rows = await tx.execute<{ id: string; code: string; name: string; name_indonesian: string | null; semester: number; sks: number; score: string }>(sql`
    select * from (${priorGradesSql(sql`select ${id}::uuid`)}) g order by semester, code`)
  return { items: [...rows].map((r) => ({ id: r.id, code: r.code, name: r.name, nameIndonesian: r.name_indonesian, semester: r.semester, sks: r.sks, score: Number(r.score) })) }
}

/** Hapus one row of the entry `id`'s list (its own or an earlier entry's); refused while that entry is locked by Lulus */
export async function deletePriorGrade(id: string, gradeId: string, actor: Actor): Promise<PriorGrades> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const [g] = await tx.execute<{ student_profile_id: string; code: string; semester: number; sks: number; score: string }>(sql`
      select student_profile_id, code, semester, sks, score from (${priorGradesSql(sql`select ${id}::uuid`)}) g where g.id = ${gradeId}`)
    if (!g) throw new AppError(404, 'NILAI_NOT_FOUND', 'Nilai sebelum sistem ini tidak ditemukan')
    await lockEntries(tx, [g.student_profile_id])
    if ((await lockedByLulus(tx, [g.student_profile_id])).size) {
      const [e] = await tx.select({ nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, g.student_profile_id))
      throw locked(e.nim, e.level)
    }
    await tx.delete(priorCourseGrades).where(eq(priorCourseGrades.id, gradeId))
    await recordAudit({
      actorId: actor.id, action: 'student.prior_grade_deleted', entityType: 'student', entityId: g.student_profile_id,
      before: { code: g.code, semester: g.semester, sks: g.sks, score: Number(g.score) },
      // Same keys, empty: Riwayat lists the fields of `after`
      after: { code: null, semester: null, sks: null, score: null }, ip: actor.ip,
    }, tx)
    return listPriorGrades(id, tx)
  })
}

const common = { tags: ['students'], security }
const GradeParam = z.object({ id: z.uuid(), gradeId: z.uuid() })

const listRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik', 'pimpinan'),
  method: 'get',
  path: '/{id}/prior-grades',
  request: { params: GradeParam.pick({ id: true }) },
  responses: { 200: { content: json(PriorGrades), description: 'Nilai sebelum sistem data program ini dan program sebelumnya, urut semester lalu kode' }, ...authErrors, 404: errors('Mahasiswa tidak ditemukan') },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}/prior-grades/{gradeId}',
  request: { params: GradeParam },
  responses: {
    200: { content: json(PriorGrades), description: 'Nilai dihapus; daftar nilai sebelum sistem yang tersisa' },
    ...authErrors,
    404: errors('Mahasiswa atau nilainya tidak ditemukan'),
    409: errors('Data programnya atau program sesudahnya sudah Lulus (NILAI_TERKUNCI)'),
    422: errors('Data tidak valid'),
  },
})

export const priorGradeRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listPriorGrades(c.req.valid('param').id), 200))
  .openapi(deleteRoute, async (c) => {
    const { id, gradeId } = c.req.valid('param')
    return c.json(await deletePriorGrade(id, gradeId, actorOf(c)), 200)
  })
