import { and, asc, count, eq, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { CodeCell, ProgramCell, SemesterCell } from '../../lib/fields.ts'
import { jurusanIdsByCode } from '../jurusan/service.ts'
import { importFailed, parseRows, writeSheet } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { LEVEL_SEMESTERS, SEMESTER_KIND_LABELS, semesterKind } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { courses } from '../courses/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { terms } from '../terms/schema.ts'
import { curriculumPackageCourses, curriculumPackages, packageFilledSql } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

export const CurriculumPackage = z.object({
  id: z.string(),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  level: z.enum(['d1', 'd2', 'd3']),
  semester: z.number().int(),
  courses: z.array(z.object({ id: z.string(), code: z.string(), name: z.string(), sks: z.number().int() })),
  totalSks: z.number().int(),
}).openapi('CurriculumPackage')
export type CurriculumPackage = z.infer<typeof CurriculumPackage>

export const OUT_OF_RANGE = 'Semester melebihi jumlah semester program'
// The message for a magang or tugas akhir semester, which takes no mata kuliah; null for a kuliah semester
const noKuliah = (level: Level, semester: number) => {
  const kind = semesterKind(level, semester)
  return kind && kind !== 'kuliah' ? `Semester ${semester} ${level.toUpperCase()} adalah semester ${SEMESTER_KIND_LABELS[kind]}, jadi tidak ada mata kuliah.` : null
}
export const outOfRange = () => new AppError(400, 'SEMESTER_OUT_OF_RANGE', OUT_OF_RANGE)

type PackageRow = { id: string; level: Level; semester: number; jurusan: { id: string; code: string; name: string } }

// One query for the courses of all given packages, sorted by code
async function withCourses(rows: PackageRow[], tx: DbOrTx = db): Promise<CurriculumPackage[]> {
  if (!rows.length) return []
  const links = await tx
    .select({ packageId: curriculumPackageCourses.packageId, id: courses.id, code: courses.code, name: courses.name, sks: courses.sks })
    .from(curriculumPackageCourses)
    .innerJoin(courses, eq(courses.id, curriculumPackageCourses.courseId))
    .where(inArray(curriculumPackageCourses.packageId, rows.map((r) => r.id)))
    .orderBy(asc(courses.code))
  return rows.map((r) => {
    const list = links.filter((l) => l.packageId === r.id).map(({ packageId: _, ...c }) => c)
    return { ...r, courses: list, totalSks: list.reduce((s, c) => s + c.sks, 0) }
  })
}

const packageColumns = {
  id: curriculumPackages.id,
  level: curriculumPackages.level,
  semester: curriculumPackages.semester,
  jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
}

export async function listPackages(q: { page: number; pageSize: number; jurusanId?: string; level?: Level }) {
  const where = and(packageFilledSql, q.jurusanId ? eq(curriculumPackages.jurusanId, q.jurusanId) : undefined, q.level ? eq(curriculumPackages.level, q.level) : undefined)
  const { total } = firstRow(await db.select({ total: count() }).from(curriculumPackages).where(where))
  const rows = await db
    .select(packageColumns)
    .from(curriculumPackages)
    .innerJoin(jurusan, eq(jurusan.id, curriculumPackages.jurusanId))
    .where(where)
    .orderBy(asc(jurusan.code), asc(curriculumPackages.level), asc(curriculumPackages.semester))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
  return { items: await withCourses(rows), page: q.page, pageSize: q.pageSize, total }
}

const codesOf = async (tx: DbOrTx, packageId: string) =>
  (await tx
    .select({ code: courses.code })
    .from(curriculumPackageCourses)
    .innerJoin(courses, eq(courses.id, curriculumPackageCourses.courseId))
    .where(eq(curriculumPackageCourses.packageId, packageId))
    .orderBy(asc(courses.code))).map((r) => r.code)

/**
 * A mata kuliah taken out of the package that still has a class in a semester not yet closed, in a kelas of the package's
 * jurusan whose program, or one of whose students' program, is the package's: who sits in that class is read from the
 * kurikulum as it is now (inOwnKurikulum), so it would leave a student who comes back from Cuti or joins the kelas out of it.
 * The board promises a change only reaches classes made after (SAK-39).
 */
async function removedInUse(tx: DbOrTx, input: { jurusanId: string; level: Level; semester: number; courseIds: string[] }, packageId: string) {
  const kept = input.courseIds.length ? sql`and pc.course_id not in (${sql.join(input.courseIds.map((id) => sql`${id}`), sql`, `)})` : sql``
  const [row] = await tx.execute<{ code: string; kelas: string }>(sql`select c.code, k.label as kelas
    from ${curriculumPackageCourses} pc join ${courses} c on c.id = pc.course_id
    join class_offerings o on o.course_id = pc.course_id and o.semester = ${input.semester} and o.cancelled_at is null
    join terms t on t.id = o.term_id and t.closed_at is null
    join cohorts k on k.id = o.cohort_id and k.jurusan_id = ${input.jurusanId}
    where pc.package_id = ${packageId} ${kept}
      -- Its current members' programs: a kelas mixes programs and has none of its own (SAK-78)
      and exists (select 1 from cohort_memberships m join student_profiles sp on sp.id = m.student_profile_id where m.cohort_id = k.id and m.ended_at is null and sp.jurusan_id = ${input.jurusanId} and sp.level = ${input.level})
    order by c.code, k.label limit 1`)
  return row
}

type PackageKey = { jurusanId: string; level: Level; semester: number }

/**
 * The rows of these packages, made or locked for a save. An emptied package keeps its row, and with it created_at, the day
 * its semester began to count for Luluskan (nilai-math.ts pastSql), so taking the mata kuliah out and putting them back
 * changes nothing. Only when a semester started while it was empty does it count from now on: Buat kelas kuliah gave
 * nothing there (SAK-94). An empty row's updated_at is when it was emptied, read here before this save moves it.
 */
const packagesForSave = (tx: DbOrTx, keys: PackageKey[]) => {
  const now = new Date()
  return tx.insert(curriculumPackages).values(keys.map((k) => ({ ...k, createdAt: now, updatedAt: now }))).onConflictDoUpdate({
    target: [curriculumPackages.jurusanId, curriculumPackages.level, curriculumPackages.semester],
    set: {
      updatedAt: now,
      createdAt: sql`case when not ${packageFilledSql} and exists (select 1 from ${terms} where ${terms.startedAt} >= ${curriculumPackages.updatedAt})
        then excluded.created_at else ${curriculumPackages.createdAt} end`,
    },
  }).returning()
}

export async function savePackage(input: { jurusanId: string; level: Level; semester: number; courseIds: string[]; before?: string[] }, actor: Actor): Promise<CurriculumPackage> {
  if (input.semester > LEVEL_SEMESTERS[input.level]) throw outOfRange()
  const refused = input.courseIds.length ? noKuliah(input.level, input.semester) : null
  if (refused) throw new AppError(400, 'SEMESTER_TANPA_KULIAH', refused)
  return db.transaction(async (tx) => {
    // Share lock: the jurusan cannot be deleted between this check and the package insert (a 500 before)
    const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, input.jurusanId)).for('share')
    if (!j) throw new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
    // Share lock: a course cannot be deleted between this check and the link insert
    const found = input.courseIds.length ? await tx.select({ id: courses.id }).from(courses).where(inArray(courses.id, input.courseIds)).for('share') : []
    if (found.length !== input.courseIds.length) throw new AppError(404, 'COURSE_NOT_FOUND', 'Mata kuliah tidak ditemukan')

    const pkg = firstRow(await packagesForSave(tx, [{ jurusanId: input.jurusanId, level: input.level, semester: input.semester }]))
    // Read under the row lock the upsert took, so a save that waited sees the one before it
    if (input.before) {
      const now = (await tx.select({ id: curriculumPackageCourses.courseId }).from(curriculumPackageCourses).where(eq(curriculumPackageCourses.packageId, pkg.id))).map((r) => r.id)
      const sorted = (l: string[]) => [...l].sort().join('\n')
      if (sorted(now) !== sorted(input.before)) {
        throw new AppError(409, 'KURIKULUM_BERUBAH', `Kurikulum semester ${input.semester} ini baru diubah orang lain. Periksa yang tampil sekarang, lalu ubah lagi bila perlu. Tidak ada yang disimpan.`)
      }
    }
    const before = await codesOf(tx, pkg.id)
    const inUse = await removedInUse(tx, input, pkg.id)
    if (inUse) throw new AppError(409, 'KURIKULUM_DIPAKAI', `${inUse.code} masih punya kelas kuliah semester ${input.semester} di semester yang belum ditutup (kelas ${inUse.kelas}). Keluarkan dari kurikulum setelah Tutup semester.`)
    await tx.delete(curriculumPackageCourses).where(eq(curriculumPackageCourses.packageId, pkg.id))
    if (input.courseIds.length) await tx.insert(curriculumPackageCourses).values(input.courseIds.map((courseId) => ({ packageId: pkg.id, courseId })))
    const after = await codesOf(tx, pkg.id)
    await recordAudit({ actorId: actor.id, action: 'curriculum_package.updated', entityType: 'curriculum_package', entityId: pkg.id, before: { courses: before }, after: { courses: after }, ip: actor.ip }, tx)

    const row = firstRow(await tx.select(packageColumns).from(curriculumPackages).innerJoin(jurusan, eq(jurusan.id, curriculumPackages.jurusanId)).where(eq(curriculumPackages.id, pkg.id)))
    return firstRow(await withCourses([row], tx))
  })
}

export const CURRICULUM_COLUMNS: readonly Column[] = [
  { key: 'jurusan', header: 'Jurusan', example: 'FBS', text: true },
  { key: 'level', header: 'Program', example: 'D1' },
  { key: 'semester', header: 'Semester', example: '1' },
  { key: 'courseCode', header: 'Kode Mata Kuliah', example: 'MK01', text: true },
]

/**
 * The kurikulum as Excel, one row per mata kuliah, filtered like the board: the import's columns first, so the file can be
 * filled into another copy's import, then the name and SKS to read it by
 */
export async function exportPackages(q: { jurusanId?: string; level?: Level }): Promise<{ file: Uint8Array; filename: string }> {
  const [picked] = q.jurusanId ? await db.select({ code: jurusan.code }).from(jurusan).where(eq(jurusan.id, q.jurusanId)) : []
  const filename = `${['kurikulum', picked?.code, q.level?.toUpperCase()].filter(Boolean).join('-').replace(/[^\w.-]+/g, '-')}.xlsx`
  const rows = await db
    .select({ jurusan: jurusan.code, level: curriculumPackages.level, semester: curriculumPackages.semester, courseCode: courses.code, courseName: courses.name, sks: courses.sks })
    .from(curriculumPackageCourses)
    .innerJoin(curriculumPackages, eq(curriculumPackages.id, curriculumPackageCourses.packageId))
    .innerJoin(jurusan, eq(jurusan.id, curriculumPackages.jurusanId))
    .innerJoin(courses, eq(courses.id, curriculumPackageCourses.courseId))
    .where(and(q.jurusanId ? eq(curriculumPackages.jurusanId, q.jurusanId) : undefined, q.level ? eq(curriculumPackages.level, q.level) : undefined))
    .orderBy(asc(jurusan.code), asc(curriculumPackages.level), asc(curriculumPackages.semester), asc(courses.code))
  const columns = [...CURRICULUM_COLUMNS, { key: 'courseName', header: 'Nama Mata Kuliah', example: '' }, { key: 'sks', header: 'SKS', example: '' }]
  return { file: await writeSheet(columns, rows.map((r) => ({ ...r, level: r.level.toUpperCase() }))), filename }
}

const RowSchema = z.object({
  jurusan: CodeCell,
  level: ProgramCell,
  semester: SemesterCell,
  courseCode: CodeCell,
})

export async function importPackages(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, CURRICULUM_COLUMNS, RowSchema)
  const header = (key: string) => CURRICULUM_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  const courseRows = valid.length ? await db.select({ id: courses.id, code: courses.code }).from(courses).where(inArray(courses.code, valid.map((v) => v.data.courseCode))) : []
  const jurusanByCode = await jurusanIdsByCode(valid.map((v) => v.data.jurusan))
  const courseByCode = new Map(courseRows.map((c) => [c.code, c.id]))
  const existing = await db
    .select({ jurusanId: curriculumPackages.jurusanId, level: curriculumPackages.level, semester: curriculumPackages.semester, courseId: curriculumPackageCourses.courseId })
    .from(curriculumPackageCourses)
    .innerJoin(curriculumPackages, eq(curriculumPackages.id, curriculumPackageCourses.packageId))
  const pairKey = (j: string, l: string, s: number, c: string) => `${j}|${l}|${s}|${c}`
  const taken = new Set(existing.map((e) => pairKey(e.jurusanId, e.level, e.semester, e.courseId)))

  const targets: { jurusanId: string; level: Level; semester: number; courseId: string }[] = []
  for (const { row, data: d } of valid) {
    const jurusanId = jurusanByCode.get(d.jurusan)
    const courseId = courseByCode.get(d.courseCode)
    const before = extra.length
    if (!jurusanId) extra.push({ row, column: header('jurusan'), message: `Jurusan ${d.jurusan} tidak ditemukan` })
    if (d.semester > LEVEL_SEMESTERS[d.level]) extra.push({ row, column: header('semester'), message: OUT_OF_RANGE })
    const refused = noKuliah(d.level, d.semester)
    if (refused) extra.push({ row, column: header('semester'), message: refused })
    if (!courseId) extra.push({ row, column: header('courseCode'), message: `Mata kuliah ${d.courseCode} tidak ditemukan` })
    if (extra.length > before || !jurusanId || !courseId) continue
    const key = pairKey(jurusanId, d.level, d.semester, courseId)
    if (taken.has(key)) extra.push({ row, column: header('courseCode'), message: `${d.courseCode} sudah ada di paket ini` })
    taken.add(key)
    targets.push({ jurusanId, level: d.level, semester: d.semester, courseId })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], CURRICULUM_COLUMNS)
  if (dryRun) return { imported: targets.length }

  await db.transaction(async (tx) => {
    const packageKey = (t: { jurusanId: string; level: string; semester: number }) => `${t.jurusanId}|${t.level}|${t.semester}`
    const distinct = [...new Map(targets.map((t) => [packageKey(t), { jurusanId: t.jurusanId, level: t.level, semester: t.semester }])).values()]
    // In one order, so two imports at once lock the rows the same way round
    distinct.sort((a, b) => packageKey(a).localeCompare(packageKey(b)))
    const packages = await packagesForSave(tx, distinct)
    const idByKey = new Map(packages.map((p) => [packageKey(p), p.id]))
    await tx.insert(curriculumPackageCourses).values(targets.map((t) => ({ packageId: idByKey.get(packageKey(t))!, courseId: t.courseId })))
    await recordAudit({ actorId: actor.id, action: 'curriculum_package.imported', entityType: 'curriculum_package', after: { count: targets.length }, ip: actor.ip }, tx)
  })
  return { imported: targets.length }
}
