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
import { LEVELS, LEVEL_SEMESTERS, SEMESTER_KIND_LABELS, semesterKind } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { recordAudit } from '../audit/service.ts'
import { courses } from '../courses/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { ScoreCell } from '../magang/nilai.ts'
import { latestCourseNilai, priorGradesSql } from '../offerings/nilai-math.ts'
import { lockedByLulus } from '../offerings/nilai.ts'
import { priorCourseGrades, studentProfiles, students } from './schema.ts'

// Nilai sebelum sistem (spec 2026-12-06-template-spi §6): one row per program entry and mata kuliah, from Excel. Found by
// NIM and Program, as the nilai import does. A row for an entry and course already there updates it.

export const PRIOR_GRADE_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '1003.24.09.2024', text: true },
  { key: 'level', header: 'Program', example: 'D3', options: LEVELS.map((l) => l.toUpperCase()) },
  { key: 'code', header: 'Kode mata kuliah', example: 'MK01', text: true },
  { key: 'semester', header: 'Semester', example: '1', note: 'Semester kuliah mata kuliah ini: 1 untuk D1, 1 atau 2 untuk D2, 1, 2 atau 5 untuk D3.' },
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
  items: z.array(z.object({
    id: z.string(), code: z.string(), name: z.string(), nameIndonesian: z.string().nullable(), semester: z.number().int(), sks: z.number().int(), score: z.number(),
    // Whether the transkrip of this entry prints it: not when a class row of the course has a final, or a nearer entry
    // of the chain has its own row of the course (transkripOf)
    used: z.boolean(),
    // Its own entry, or a later one of the chain, is Lulus: Hapus is refused (NILAI_TERKUNCI)
    locked: z.boolean(),
  })),
}).openapi('PriorGrades')
export type PriorGrades = z.infer<typeof PriorGrades>

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const locked = (nim: string, level: Level) =>
  new AppError(409, 'NILAI_TERKUNCI', `${nim} sudah Lulus, jadi nilai ${level.toUpperCase()}-nya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.`)

// The entries locked like applyGrade's: after the rounds lock, so a Luluskan beside it waits or has finished. Each with its
// program as it is now: the rows were checked against the one read before the transaction
// The entries whose transkrip is printed: the entry or a later one of its chain holds a No Sertifikat. Those later entries
// are locked as lockCertificate takes them, so a transkrip download beside the import gave its number first or waits
async function numbered(tx: DbOrTx, ids: string[]): Promise<Set<string>> {
  const rows = await tx.execute<{ root: string; numbered: boolean }>(sql`
    with recursive chain(root, id) as (
      select ${studentProfiles.id}, ${studentProfiles.id} from ${studentProfiles} where ${inArray(studentProfiles.id, ids)}
      union all
      select chain.root, p.id from chain join ${studentProfiles} p on p.previous_profile_id = chain.id
    )
    select chain.root, p.certificate_number is not null as numbered from chain join ${studentProfiles} p on p.id = chain.id
    order by p.id for no key update of p`)
  return new Set([...rows].filter((r) => r.numbered).map((r) => r.root))
}
const printed = (nim: string, level: Level) =>
  new AppError(409, 'NILAI_TERKUNCI', `Transkrip ${nim} ${level.toUpperCase()} sudah punya No Sertifikat, jadi nilainya tidak diubah lagi.`)

const lockEntries = (tx: DbOrTx, ids: string[]) =>
  tx.select({ id: studentProfiles.id, level: studentProfiles.level }).from(studentProfiles).where(inArray(studentProfiles.id, ids)).orderBy(asc(studentProfiles.id)).for('no key update')

/**
 * Impor nilai sebelum sistem: every row checked, then all go in or none, one audit row each. Refused per row: an unknown
 * NIM+Program or course, a semester past the program's or with no kuliah, a course with a nilai in a kelas kuliah of the entry's chain (that
 * one wins); the whole file when the transkrip of an entry, or of a later one of its chain, has a No Sertifikat
 * (NILAI_TERKUNCI). A Lulus entry with no number yet still takes them (owner, 2026-12-13, SAK-70).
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
    const kind = semesterKind(data.level, data.semester)
    if (!kind) extra.push({ row, column: header('semester'), message: `Program ${data.level.toUpperCase()} hanya sampai semester ${LEVEL_SEMESTERS[data.level]}` })
    // A magang or tugas akhir semester has no mata kuliah (owner, 2026-12-08)
    else if (kind !== 'kuliah') extra.push({ row, column: header('semester'), message: `Semester ${data.semester} ${data.level.toUpperCase()} adalah semester ${SEMESTER_KIND_LABELS[kind]}, tanpa mata kuliah` })
    if (entry && course) planned.push({ row, entry, course, semester: data.semester, score: data.score })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], PRIOR_GRADE_COLUMNS)

  const ids = [...new Set(planned.map((p) => p.entry.id))]
  const rollback = new Error('dry run')
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      // A program fix committed since the rows were checked: they may not fit the program now (SAK-23)
      const levelNow = new Map((await lockEntries(tx, ids)).map((e) => [e.id, e.level]))
      if (planned.some((p) => levelNow.get(p.entry.id) !== p.entry.level)) throw new AppError(409, 'IMPORT_CONFLICT', 'Data berubah saat impor berlangsung. Unggah ulang file.')
      // A Lulus entry still takes them until its transkrip has a No Sertifikat, so one whose earlier semesters were never
      // imported can be put right (owner, 2026-12-13, SAK-70)
      const done = await numbered(tx, ids)
      const first = planned.find((p) => done.has(p.entry.id))
      if (first) throw printed(first.entry.nim, first.entry.level)
      // A kelas kuliah nilai of the chain wins on the transkrip; a class row with no final yet doesn't count
      const graded = ids.length ? await tx.execute<{ root: string; code: string }>(sql`
        select root, code from (${latestCourseNilai(sql`select ${studentProfiles.id} from ${studentProfiles} where ${inArray(studentProfiles.id, ids)}`)}) x where final is not null`) : []
      const has = new Set([...graded].map((g) => `${g.root}|${g.code}`))
      const refused = planned.filter((p) => has.has(`${p.entry.id}|${p.course.code}`))
      if (refused.length) throw importFailed(refused.map((p) => ({ row: p.row, column: header('code'), message: 'Mata kuliah ini sudah punya nilai di sistem' })), PRIOR_GRADE_COLUMNS)
      // What each row replaces, for its audit row
      const old = ids.length ? await tx.select({ studentProfileId: priorCourseGrades.studentProfileId, courseId: priorCourseGrades.courseId, semester: priorCourseGrades.semester, sks: priorCourseGrades.sks, score: priorCourseGrades.score })
        .from(priorCourseGrades).where(inArray(priorCourseGrades.studentProfileId, ids)) : []
      const oldOf = new Map(old.map((o) => [`${o.studentProfileId}|${o.courseId}`, o]))
      if (planned.length) {
        await tx.insert(priorCourseGrades)
          .values(planned.map((p) => ({ studentProfileId: p.entry.id, courseId: p.course.id, semester: p.semester, sks: p.course.sks, score: p.score.toString(), createdById: actor.id })))
          .onConflictDoUpdate({
            target: [priorCourseGrades.studentProfileId, priorCourseGrades.courseId],
            set: { semester: sql`excluded.semester`, sks: sql`excluded.sks`, score: sql`excluded.score`, updatedAt: sql`now()` },
          })
      }
      // One audit row per row, on its entry, so Riwayat lists it and shows the nilai it replaced
      for (const p of planned) {
        const was = oldOf.get(`${p.entry.id}|${p.course.id}`)
        await recordAudit({
          actorId: actor.id, action: 'student.prior_grades_imported', entityType: 'student', entityId: p.entry.id,
          before: was ? { semester: was.semester, sks: was.sks, score: Number(was.score) } : {},
          after: { code: p.course.code, semester: p.semester, sks: p.course.sks, score: p.score }, ip: actor.ip,
        }, tx)
      }
      if (dryRun) throw rollback
    })
  } catch (err) {
    // A race on a key or the entry FK is IMPORT_CONFLICT (importRoutes)
    if (err !== rollback) throw err
  }
  return { imported: planned.length }
}

/** The entry's nilai sebelum sistem and its earlier entries', by semester then code, each marked used (on the transkrip) and locked (by a Lulus) */
export async function listPriorGrades(id: string, tx: DbOrTx = db): Promise<PriorGrades> {
  const [entry] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, id))
  if (!entry) throw studentNotFound()
  const ids = sql`select ${id}::uuid`
  const rows = [...await tx.execute<{ id: string; student_profile_id: string; code: string; name: string; name_indonesian: string | null; semester: number; sks: number; score: string; used: boolean }>(sql`
    select g.*, g.depth = min(g.depth) over (partition by g.course_id)
      and not exists (select 1 from (${latestCourseNilai(ids)}) k where k.code = g.code and k.final is not null) as used
    from (${priorGradesSql(ids)}) g order by semester, code, depth`)]
  const locked = await lockedByLulus(tx, [...new Set(rows.map((r) => r.student_profile_id))])
  return { items: rows.map((r) => ({ id: r.id, code: r.code, name: r.name, nameIndonesian: r.name_indonesian, semester: r.semester, sks: r.sks, score: Number(r.score), used: r.used, locked: locked.has(r.student_profile_id) })) }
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
