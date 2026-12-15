import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { KelasCode, WaveCell, YearCell } from '../../lib/fields.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { INTAKE_WAVES, INTAKE_WAVE_LABELS, LEVELS, LEVEL_SEMESTERS } from '../../types.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { jurusan } from '../jurusan/schema.ts'
import { classOfferings } from '../offerings/schema.ts'
import { cohortMemberships, currentPeriods, studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { cohorts } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

export const Cohort = z.object({
  id: z.string(),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  // A kelas is one jurusan and one intake and mixes programs (SPI, 2026-11-27): the programs of the students in it now
  programs: z.array(z.enum(LEVELS)),
  // Graduates whose last kelas this was: Lulus ends the membership (the owner, 2026-11-27), so they are not in studentCount
  graduateCount: z.number().int(),
  intakeYear: z.number().int(),
  intakeWave: z.enum(INTAKE_WAVES),
  label: z.string(),
  // Semester Berjalan: the semester of its classes in the latest term up to the active one; before its first classes, the
  // starting semester set on the kelas. A term away on magang has no classes, so it doesn't count (the owner, 2026-11-20)
  currentSemester: z.number().int(),
  // Once the kelas has classes, its semester follows them and can't be typed in
  hasClasses: z.boolean(),
  // Students in the kelas now, and how many of them are In house (the ones who sit in its classes)
  studentCount: z.number().int(),
  inHouseCount: z.number().int(),
  name: z.string(),
}).openapi('Cohort')
export type Cohort = z.infer<typeof Cohort>

const notFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
// Codes are unique across every jurusan and year, so the clash may be a kelas outside staff's filtered list
const TAKEN = 'Kode kelas ini sudah dipakai kelas lain. Cari kodenya di halaman Kelas tanpa filter.'
const exists = () => new AppError(409, 'COHORT_EXISTS', TAKEN)
const inUse = () => new AppError(409, 'COHORT_IN_USE', 'Kelas masih memiliki mahasiswa, lulusan atau kelas kuliah')
const OUT_OF_RANGE = 'Semester melebihi jumlah semester program'
// Any program may join a kelas, so its semester goes as far as the longest program's
const LAST_SEMESTER = Math.max(...Object.values(LEVEL_SEMESTERS))
const outOfRange = () => new AppError(400, 'SEMESTER_OUT_OF_RANGE', OUT_OF_RANGE)

// The code migration 0009 gave each kelas made before codes were system-wide (FBS D2 2026 NR-A became FBS2-26NA);
// the demo seed and the tests build theirs the same way. A kelas is named by its code alone (owner, 2026-11-26).
export const kelasCode = (g: { jurusanCode: string; level: Level; intakeYear: number; intakeWave: IntakeWave; letter: string }) =>
  `${g.jurusanCode}${g.level.slice(1)}-${String(g.intakeYear).slice(2)}${g.intakeWave === 'non_reguler' ? 'N' : ''}${g.letter}`

const columns = {
  id: cohorts.id,
  // The programs of its members who haven't finished: In house, on magang or on Cuti. Buat kelas kuliah leaves out the Cuti
  // ones (students/classes.ts kelasPrograms)
  programs: sql<Level[]>`(select coalesce(json_agg(distinct p.level order by p.level), '[]') from ${cohortMemberships} m
    join ${studentProfiles} p on p.id = m.student_profile_id join ${currentPeriods} cp on cp.student_profile_id = m.student_profile_id
    where m.cohort_id = ${cohorts.id} and m.ended_at is null and cp.status in ('in_house', 'training', 'cuti'))`,
  intakeYear: cohorts.intakeYear,
  intakeWave: cohorts.intakeWave,
  label: cohorts.label,
  currentSemester: sql<number>`coalesce((select o.semester from ${classOfferings} o join ${terms} t on t.id = o.term_id
    where o.cohort_id = ${cohorts.id} and (t.is_active or t.academic_year * 2 + (t.kind = 'genap')::int
      < coalesce((select a.academic_year * 2 + (a.kind = 'genap')::int from ${terms} a where a.is_active), 2147483647))
    order by t.academic_year desc, t.kind desc limit 1), ${cohorts.currentSemester})`.mapWith(Number),
  hasClasses: sql<boolean>`exists (select 1 from ${classOfferings} o where o.cohort_id = ${cohorts.id})`,
  graduateCount: sql<number>`(select count(distinct m.student_profile_id) from ${cohortMemberships} m
    join ${currentPeriods} cp on cp.student_profile_id = m.student_profile_id and cp.status = 'lulus'
    where m.cohort_id = ${cohorts.id} and m.ended_at = (select max(x.ended_at) from ${cohortMemberships} x where x.student_profile_id = m.student_profile_id))`.mapWith(Number),
  studentCount: sql<number>`(select count(*) from ${cohortMemberships} m where m.cohort_id = ${cohorts.id} and m.ended_at is null)`.mapWith(Number),
  inHouseCount: sql<number>`(select count(*) from ${cohortMemberships} m join ${currentPeriods} cp on cp.student_profile_id = m.student_profile_id
    where m.cohort_id = ${cohorts.id} and m.ended_at is null and cp.status = 'in_house')`.mapWith(Number),
  jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
}
type Row = { id: string; programs: Level[]; graduateCount: number; intakeYear: number; intakeWave: IntakeWave; label: string; currentSemester: number; hasClasses: boolean; studentCount: number; inHouseCount: number; jurusan: { id: string; code: string; name: string } }

const view = (r: Row): Cohort => ({ ...r, name: r.label })

// Races past the pre-checks land on the unique index; only a delete can trip the foreign key (members and class offerings)
const mapPgError = (err: unknown, fkMeansInUse = false): unknown => {
  const { code } = pgError(err)
  return code === '23505' ? exists() : code === '23503' && fkMeansInUse ? inUse() : err
}

async function load(id: string, tx: Pick<typeof db, 'select'> = db): Promise<Cohort | undefined> {
  const [row] = await tx.select(columns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(eq(cohorts.id, id))
  return row && view(row)
}

// Angkatan sorts as its cell reads: jurusan, tahun masuk, gelombang; Semester by the one shown, from the classes
export const COHORT_SORTS = ['label', 'angkatan', 'currentSemester', 'studentCount'] as const
const SORT_COLUMNS = { label: cohorts.label, angkatan: [jurusan.code, cohorts.intakeYear, cohorts.intakeWave], currentSemester: columns.currentSemester, studentCount: columns.studentCount }

export async function listCohorts(q: { page: number; pageSize: number; jurusanId?: string; intakeYear?: number; intakeWave?: IntakeWave; sort?: (typeof COHORT_SORTS)[number]; dir?: 'asc' | 'desc' }) {
  const where = and(
    q.jurusanId ? eq(cohorts.jurusanId, q.jurusanId) : undefined,
    q.intakeYear ? eq(cohorts.intakeYear, q.intakeYear) : undefined,
    q.intakeWave ? eq(cohorts.intakeWave, q.intakeWave) : undefined,
  )
  const { total } = firstRow(await db.select({ total: count() }).from(cohorts).where(where))
  const rows = await db
    .select(columns)
    .from(cohorts)
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(where)
    .orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), desc(cohorts.intakeYear), asc(jurusan.code), asc(cohorts.intakeWave), asc(cohorts.label))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

export async function createCohort(input: { jurusanId: string; intakeYear: number; intakeWave?: IntakeWave; label: string; currentSemester: number }, actor: Actor): Promise<Cohort> {
  if (input.currentSemester > LAST_SEMESTER) throw outOfRange()
  try {
    return await db.transaction(async (tx) => {
      const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, input.jurusanId)).for('share')
      if (!j) throw new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
      const [taken] = await tx.select({ id: cohorts.id }).from(cohorts).where(eq(cohorts.label, input.label))
      if (taken) throw exists()
      const row = firstRow(await tx.insert(cohorts).values(input).returning({ id: cohorts.id }))
      const created = (await load(row.id, tx))!
      await recordAudit({ actorId: actor.id, action: 'cohort.created', entityType: 'cohort', entityId: row.id, after: created, ip: actor.ip }, tx)
      return created
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function updateCohort(id: string, patch: { label?: string; currentSemester?: number; intakeWave?: IntakeWave }, actor: Actor): Promise<Cohort> {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(cohorts).where(eq(cohorts.id, id)).for('update')
      if (!current) throw notFound()
      // Up to the longest program among its students; an empty kelas, to the longest of all. Asked only of a new
      // semester, so a kelas whose students changed since can still be renamed with its semester as it is (SAK-27)
      if (patch.currentSemester !== undefined && patch.currentSemester !== current.currentSemester) {
        const programs = (await load(id, tx))!.programs
        const last = programs.length ? Math.max(...programs.map((l) => LEVEL_SEMESTERS[l])) : LAST_SEMESTER
        if (patch.currentSemester > last) throw outOfRange()
      }
      if (patch.currentSemester !== undefined && patch.currentSemester !== current.currentSemester
        && (await tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, id)).limit(1)).length) {
        throw new AppError(409, 'COHORT_HAS_CLASSES', 'Kelas ini sudah punya kelas kuliah, jadi semester ke-nya mengikuti kelas kuliah itu dan tidak bisa diubah di sini.')
      }
      // Its students must match its gelombang, so it changes only before anyone has joined
      if (patch.intakeWave !== undefined && patch.intakeWave !== current.intakeWave
        && (await tx.select({ id: cohortMemberships.id }).from(cohortMemberships).where(and(eq(cohortMemberships.cohortId, id), isNull(cohortMemberships.endedAt))).limit(1)).length) {
        throw new AppError(409, 'COHORT_HAS_STUDENTS', 'Kelas ini sudah punya mahasiswa. Pindahkan mahasiswanya dulu sebelum mengubah gelombang masuknya.')
      }
      if (patch.label !== undefined && patch.label !== current.label) {
        const [taken] = await tx.select({ id: cohorts.id }).from(cohorts).where(eq(cohorts.label, patch.label))
        if (taken) throw exists()
      }
      const keys = (['label', 'currentSemester', 'intakeWave'] as const).filter((k) => patch[k] !== undefined && patch[k] !== current[k])
      if (!keys.length) return (await load(id, tx))!
      const changes = Object.fromEntries(keys.map((k) => [k, patch[k]]))
      await tx.update(cohorts).set({ ...changes, updatedAt: new Date() }).where(eq(cohorts.id, id))
      const updated = (await load(id, tx))!
      await recordAudit({ actorId: actor.id, action: 'cohort.updated', entityType: 'cohort', entityId: id, before: Object.fromEntries(keys.map((k) => [k, current[k]])), after: changes, ip: actor.ip }, tx)
      return updated
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function deleteCohort(id: string, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const before = await load(id, tx)
      if (!before) throw notFound()
      // Its graduates' Riwayat kelas still names it
      if (before.graduateCount) throw inUse()
      // Memberships that have ended no longer hold the kelas: the audit log keeps who moved where. One still open does.
      await tx.delete(cohortMemberships).where(and(eq(cohortMemberships.cohortId, id), isNotNull(cohortMemberships.endedAt)))
      await tx.delete(cohorts).where(eq(cohorts.id, id))
      await recordAudit({ actorId: actor.id, action: 'cohort.deleted', entityType: 'cohort', entityId: id, before, ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err, true)
  }
}

export const COHORT_COLUMNS: readonly Column[] = [
  { key: 'jurusan', header: 'Jurusan', example: 'FBS', text: true },
  { key: 'intakeYear', header: 'Tahun masuk', example: '2026' },
  { key: 'intakeWave', header: 'Gelombang masuk', example: 'Reguler', options: Object.values(INTAKE_WAVE_LABELS), note: 'Boleh kosong (sama dengan Reguler).', optional: true },
  { key: 'label', header: 'Kelas', example: 'FBS-26A', text: true, note: 'Kode kelas, 1-12 huruf, angka, spasi atau tanda hubung; tidak boleh sama dengan kelas lain.' },
  { key: 'currentSemester', header: 'Semester sekarang', example: '1' },
]

const SEMESTER_MESSAGE = 'Semester harus angka 1 atau lebih'
const RowSchema = z.object({
  jurusan: z.string().trim().toUpperCase().min(1),
  intakeYear: YearCell,
  intakeWave: WaveCell,
  label: KelasCode,
  currentSemester: z.coerce.number(SEMESTER_MESSAGE).int(SEMESTER_MESSAGE).min(1, SEMESTER_MESSAGE),
})

export async function importCohorts(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, COHORT_COLUMNS, RowSchema)
  const header = (key: string) => COHORT_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  const jurusanRows = valid.length ? await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan).where(inArray(jurusan.code, valid.map((v) => v.data.jurusan))) : []
  const jurusanByCode = new Map(jurusanRows.map((j) => [j.code, j.id]))
  const labels = valid.map((v) => v.data.label)
  const taken = new Set(labels.length ? (await db.select({ label: cohorts.label }).from(cohorts).where(inArray(cohorts.label, labels))).map((c) => c.label) : [])

  const targets: (typeof cohorts.$inferInsert)[] = []
  // Every row's code, a refused row's too, so a repeat of it is named on this upload
  const seen = new Set<string>()
  for (const { row, data: d } of valid) {
    const jurusanId = jurusanByCode.get(d.jurusan)
    const before = extra.length
    const repeated = seen.has(d.label)
    seen.add(d.label)
    if (!jurusanId) extra.push({ row, column: header('jurusan'), message: `Jurusan ${d.jurusan} tidak ditemukan` })
    if (d.currentSemester > LAST_SEMESTER) extra.push({ row, column: header('currentSemester'), message: OUT_OF_RANGE })
    if (!jurusanId) continue
    if (repeated) {
      extra.push({ row, column: header('label'), message: `Kelas ${d.label} muncul lebih dari sekali` })
    } else if (taken.has(d.label)) {
      extra.push({ row, column: header('label'), message: TAKEN })
    } else if (extra.length === before) {
      targets.push({ jurusanId, intakeYear: d.intakeYear, intakeWave: d.intakeWave, label: d.label, currentSemester: d.currentSemester })
    }
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], COHORT_COLUMNS)
  if (dryRun) return { imported: targets.length }

  try {
    await db.transaction(async (tx) => {
      await tx.insert(cohorts).values(targets)
      await recordAudit({ actorId: actor.id, action: 'cohort.imported', entityType: 'cohort', after: { count: targets.length }, ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
  return { imported: targets.length }
}
