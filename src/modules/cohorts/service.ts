import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { ProgramCell, WaveCell, YearCell } from '../../lib/fields.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { INTAKE_WAVES, INTAKE_WAVE_LABELS, LEVEL_SEMESTERS } from '../../types.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { jurusan } from '../jurusan/schema.ts'
import { classOfferings } from '../offerings/schema.ts'
import { cohortMemberships, currentPeriods } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { cohorts } from './schema.ts'

export const Cohort = z.object({
  id: z.string(),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  level: z.enum(['d1', 'd2', 'd3']),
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
const exists = () => new AppError(409, 'COHORT_EXISTS', 'Kelas ini sudah ada')
const inUse = () => new AppError(409, 'COHORT_IN_USE', 'Kelas masih memiliki mahasiswa atau mata kuliah')
const OUT_OF_RANGE = 'Semester melebihi jumlah semester program'
const outOfRange = () => new AppError(400, 'SEMESTER_OUT_OF_RANGE', OUT_OF_RANGE)

// A Non-reguler kelas carries NR- before its letter; a Reguler one keeps the plain name (owner, 2026-11-22)
export const cohortName = (c: { jurusanCode: string; level: Level; intakeYear: number; intakeWave: IntakeWave; label: string }) =>
  `${c.jurusanCode} ${c.level.toUpperCase()} ${c.intakeYear} ${c.intakeWave === 'non_reguler' ? 'NR-' : ''}${c.label}`

const columns = {
  id: cohorts.id,
  level: cohorts.level,
  intakeYear: cohorts.intakeYear,
  intakeWave: cohorts.intakeWave,
  label: cohorts.label,
  currentSemester: sql<number>`coalesce((select o.semester from ${classOfferings} o join ${terms} t on t.id = o.term_id
    where o.cohort_id = ${cohorts.id} and (t.is_active or t.academic_year * 2 + (t.kind = 'genap')::int
      < coalesce((select a.academic_year * 2 + (a.kind = 'genap')::int from ${terms} a where a.is_active), 2147483647))
    order by t.academic_year desc, t.kind desc limit 1), ${cohorts.currentSemester})`.mapWith(Number),
  hasClasses: sql<boolean>`exists (select 1 from ${classOfferings} o where o.cohort_id = ${cohorts.id})`,
  studentCount: sql<number>`(select count(*) from ${cohortMemberships} m where m.cohort_id = ${cohorts.id} and m.ended_at is null)`.mapWith(Number),
  inHouseCount: sql<number>`(select count(*) from ${cohortMemberships} m join ${currentPeriods} cp on cp.student_profile_id = m.student_profile_id
    where m.cohort_id = ${cohorts.id} and m.ended_at is null and cp.status = 'in_house')`.mapWith(Number),
  jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
}
type Row = { id: string; level: Level; intakeYear: number; intakeWave: IntakeWave; label: string; currentSemester: number; hasClasses: boolean; studentCount: number; inHouseCount: number; jurusan: { id: string; code: string; name: string } }

const view = (r: Row): Cohort => ({ ...r, name: cohortName({ jurusanCode: r.jurusan.code, ...r }) })

// Races past the pre-checks land on the unique index; only a delete can trip the foreign key (members and class offerings)
const mapPgError = (err: unknown, fkMeansInUse = false): unknown => {
  const { code } = pgError(err)
  return code === '23505' ? exists() : code === '23503' && fkMeansInUse ? inUse() : err
}

async function load(id: string, tx: Pick<typeof db, 'select'> = db): Promise<Cohort | undefined> {
  const [row] = await tx.select(columns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(eq(cohorts.id, id))
  return row && view(row)
}

export async function listCohorts(q: { page: number; pageSize: number; jurusanId?: string; level?: Level; intakeYear?: number; intakeWave?: IntakeWave }) {
  const where = and(
    q.jurusanId ? eq(cohorts.jurusanId, q.jurusanId) : undefined,
    q.level ? eq(cohorts.level, q.level) : undefined,
    q.intakeYear ? eq(cohorts.intakeYear, q.intakeYear) : undefined,
    q.intakeWave ? eq(cohorts.intakeWave, q.intakeWave) : undefined,
  )
  const [{ total }] = await db.select({ total: count() }).from(cohorts).where(where)
  const rows = await db
    .select(columns)
    .from(cohorts)
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(where)
    .orderBy(desc(cohorts.intakeYear), asc(jurusan.code), asc(cohorts.level), asc(cohorts.intakeWave), asc(cohorts.label))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

export async function createCohort(input: { jurusanId: string; level: Level; intakeYear: number; intakeWave?: IntakeWave; label: string; currentSemester: number }, actor: Actor): Promise<Cohort> {
  if (input.currentSemester > LEVEL_SEMESTERS[input.level]) throw outOfRange()
  try {
    return await db.transaction(async (tx) => {
      const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, input.jurusanId)).for('share')
      if (!j) throw new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
      const [taken] = await tx.select({ id: cohorts.id }).from(cohorts).where(and(eq(cohorts.jurusanId, input.jurusanId), eq(cohorts.level, input.level), eq(cohorts.intakeYear, input.intakeYear), eq(cohorts.intakeWave, input.intakeWave ?? 'reguler'), eq(cohorts.label, input.label)))
      if (taken) throw exists()
      const [row] = await tx.insert(cohorts).values(input).returning({ id: cohorts.id })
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
      if ((patch.currentSemester ?? current.currentSemester) > LEVEL_SEMESTERS[current.level]) throw outOfRange()
      if (patch.currentSemester !== undefined && patch.currentSemester !== current.currentSemester
        && (await tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, id)).limit(1)).length) {
        throw new AppError(409, 'COHORT_HAS_CLASSES', 'Kelas ini sudah punya mata kuliah, jadi semester ke-nya mengikuti mata kuliah itu dan tidak bisa diubah di sini.')
      }
      // Its students must match its gelombang, so it changes only before anyone has joined
      if (patch.intakeWave !== undefined && patch.intakeWave !== current.intakeWave
        && (await tx.select({ id: cohortMemberships.id }).from(cohortMemberships).where(and(eq(cohortMemberships.cohortId, id), isNull(cohortMemberships.endedAt))).limit(1)).length) {
        throw new AppError(409, 'COHORT_HAS_STUDENTS', 'Kelas ini sudah punya mahasiswa. Pindahkan mahasiswanya dulu sebelum mengubah gelombang masuknya.')
      }
      const label = patch.label ?? current.label
      const intakeWave = patch.intakeWave ?? current.intakeWave
      if (label !== current.label || intakeWave !== current.intakeWave) {
        const [taken] = await tx.select({ id: cohorts.id }).from(cohorts).where(and(eq(cohorts.jurusanId, current.jurusanId), eq(cohorts.level, current.level), eq(cohorts.intakeYear, current.intakeYear), eq(cohorts.intakeWave, intakeWave), eq(cohorts.label, label)))
        if (taken) throw exists()
      }
      const keys = (['label', 'currentSemester', 'intakeWave'] as const).filter((k) => patch[k] !== undefined && patch[k] !== current[k])
      const before = (await load(id, tx))!
      if (!keys.length) return before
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
  { key: 'level', header: 'Program', example: 'D2' },
  { key: 'intakeYear', header: 'Tahun masuk', example: '2026' },
  { key: 'intakeWave', header: 'Gelombang masuk', example: 'Reguler', options: Object.values(INTAKE_WAVE_LABELS), note: 'Boleh kosong (sama dengan Reguler).', optional: true },
  { key: 'label', header: 'Kelas', example: 'A', text: true },
  { key: 'currentSemester', header: 'Semester sekarang', example: '1' },
]

const SEMESTER_MESSAGE = 'Semester harus angka 1 atau lebih'
const RowSchema = z.object({
  jurusan: z.string().trim().toUpperCase().min(1),
  level: ProgramCell,
  intakeYear: YearCell,
  intakeWave: WaveCell,
  label: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,3}$/, 'Kelas harus 1 sampai 3 huruf atau angka'),
  currentSemester: z.coerce.number(SEMESTER_MESSAGE).int(SEMESTER_MESSAGE).min(1, SEMESTER_MESSAGE),
})

export async function importCohorts(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, COHORT_COLUMNS, RowSchema)
  const header = (key: string) => COHORT_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  const jurusanRows = valid.length ? await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan).where(inArray(jurusan.code, valid.map((v) => v.data.jurusan))) : []
  const jurusanByCode = new Map(jurusanRows.map((j) => [j.code, j.id]))
  const existing = jurusanRows.length ? await db.select().from(cohorts).where(inArray(cohorts.jurusanId, jurusanRows.map((j) => j.id))) : []
  const key = (j: string, level: string, year: number, wave: string | undefined, label: string) => `${j}|${level}|${year}|${wave ?? 'reguler'}|${label}`
  const taken = new Set(existing.map((e) => key(e.jurusanId, e.level, e.intakeYear, e.intakeWave, e.label)))

  const targets: (typeof cohorts.$inferInsert)[] = []
  for (const { row, data: d } of valid) {
    const jurusanId = jurusanByCode.get(d.jurusan)
    const before = extra.length
    if (!jurusanId) extra.push({ row, column: header('jurusan'), message: `Jurusan ${d.jurusan} tidak ditemukan` })
    if (d.currentSemester > LEVEL_SEMESTERS[d.level]) extra.push({ row, column: header('currentSemester'), message: OUT_OF_RANGE })
    if (!jurusanId) continue
    const k = key(jurusanId, d.level, d.intakeYear, d.intakeWave, d.label)
    if (targets.some((t) => key(t.jurusanId, t.level, t.intakeYear, t.intakeWave, t.label) === k)) {
      extra.push({ row, column: header('label'), message: `Kelas ${cohortName({ jurusanCode: d.jurusan, ...d })} muncul lebih dari sekali` })
    } else if (taken.has(k)) {
      extra.push({ row, column: header('label'), message: 'Kelas ini sudah ada' })
    } else if (extra.length === before) {
      targets.push({ jurusanId, level: d.level, intakeYear: d.intakeYear, intakeWave: d.intakeWave, label: d.label, currentSemester: d.currentSemester })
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
