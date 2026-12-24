import { asc, count, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../db/errors.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { DEFAULT_COURSE_WEIGHTS, courses } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

const SUM_MESSAGE = 'Jumlah bobot harus 100'

export const Weights = z.object({
  kehadiran: z.number().int().min(0).max(100),
  tugas: z.number().int().min(0).max(100),
  sikap: z.number().int().min(0).max(100),
  praktik: z.number().int().min(0).max(100),
  ujian: z.number().int().min(0).max(100),
}).refine((w) => w.kehadiran + w.tugas + w.sikap + w.praktik + w.ujian === 100, SUM_MESSAGE).openapi('CourseWeights')
type Weights = z.infer<typeof Weights>

export const Course = z.object({ id: z.string(), code: z.string(), name: z.string(), nameIndonesian: z.string().nullable(), sks: z.number().int(), weights: Weights }).openapi('Course')
export type Course = z.infer<typeof Course>

const notFound = () => new AppError(404, 'COURSE_NOT_FOUND', 'Mata kuliah tidak ditemukan')
const codeTaken = () => new AppError(409, 'COURSE_CODE_TAKEN', 'Kode mata kuliah sudah digunakan')
const inUse = (places = ['kurikulum atau di kelas kuliah']) => new AppError(409, 'COURSE_IN_USE', `Mata kuliah ini masih dipakai di ${places.join(', di ')}, jadi tidak bisa dihapus.`)

// What still holds a mata kuliah, named so staff can find it: a nilai sebelum sistem or a cancelled kelas kuliah too (SAK-100)
async function holders(tx: DbOrTx, id: string): Promise<string[]> {
  const r = firstRow([...(await tx.execute(sql`select
    exists (select 1 from curriculum_package_courses where course_id = ${id}) as kurikulum,
    exists (select 1 from class_offerings where course_id = ${id} and cancelled_at is null) as live,
    exists (select 1 from class_offerings where course_id = ${id} and cancelled_at is not null) as cancelled,
    exists (select 1 from prior_course_grades where course_id = ${id}) as prior`))])
  return [r.kurikulum && 'kurikulum', r.live && 'kelas kuliah', r.cancelled && 'kelas kuliah yang dibatalkan', r.prior && 'nilai sebelum sistem'].filter((p): p is string => !!p)
}

const view = (r: typeof courses.$inferSelect): Course => ({
  id: r.id,
  code: r.code,
  name: r.name,
  nameIndonesian: r.nameIndonesian,
  sks: r.sks,
  weights: { kehadiran: r.weightKehadiran, tugas: r.weightTugas, sikap: r.weightSikap, praktik: r.weightPraktik, ujian: r.weightUjian },
})

const weightColumns = (w: Weights) => ({ weightKehadiran: w.kehadiran, weightTugas: w.tugas, weightSikap: w.sikap, weightPraktik: w.praktik, weightUjian: w.ujian })

// Races past the pre-check land on the unique index; the foreign key guards deletes
const mapPgError = (err: unknown): unknown => {
  const { code } = pgError(err)
  return code === '23505' ? codeTaken() : code === '23503' ? inUse() : err
}

export const COURSE_SORTS = ['code', 'name', 'sks'] as const
const SORT_COLUMNS = { code: courses.code, name: courses.name, sks: courses.sks }

export async function listCourses(q: { page: number; pageSize: number; search?: string; sort?: (typeof COURSE_SORTS)[number]; dir?: 'asc' | 'desc' }) {
  const like = q.search ? `%${q.search.replace(/[\\%_]/g, '\\$&')}%` : undefined
  const where = like ? or(ilike(courses.code, like), ilike(courses.name, like), ilike(courses.nameIndonesian, like)) : undefined
  const { total } = firstRow(await db.select({ total: count() }).from(courses).where(where))
  const rows = await db.select().from(courses).where(where).orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), asc(courses.code)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

export async function createCourse(input: { code: string; name: string; nameIndonesian: string; sks: number; weights?: Weights }, actor: Actor): Promise<Course> {
  const values = { code: input.code, name: input.name, nameIndonesian: input.nameIndonesian, sks: input.sks, ...weightColumns(input.weights ?? DEFAULT_COURSE_WEIGHTS) }
  try {
    return await db.transaction(async (tx) => {
      const [taken] = await tx.select({ id: courses.id }).from(courses).where(eq(courses.code, input.code))
      if (taken) throw codeTaken()
      const row = firstRow(await tx.insert(courses).values(values).returning())
      await recordAudit({ actorId: actor.id, action: 'course.created', entityType: 'course', entityId: row.id, after: view(row), ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function updateCourse(id: string, patch: { code?: string; name?: string; nameIndonesian?: string; sks?: number; weights?: Weights }, actor: Actor): Promise<Course> {
  const { weights, ...rest } = patch
  const wanted: Record<string, unknown> = { ...rest, ...(weights ? weightColumns(weights) : {}) }
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(courses).where(eq(courses.id, id)).for('update')
      if (!current) throw notFound()
      const keys = Object.keys(wanted).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k as keyof typeof current])
      if (patch.code !== undefined && patch.code !== current.code) {
        const [taken] = await tx.select({ id: courses.id }).from(courses).where(eq(courses.code, patch.code))
        if (taken) throw codeTaken()
      }
      if (!keys.length) return view(current)
      const before = Object.fromEntries(keys.map((k) => [k, current[k as keyof typeof current]]))
      const after = Object.fromEntries(keys.map((k) => [k, wanted[k]]))
      const row = firstRow(await tx.update(courses).set({ ...after, updatedAt: new Date() }).where(eq(courses.id, id)).returning())
      await recordAudit({ actorId: actor.id, action: 'course.updated', entityType: 'course', entityId: id, before, after, ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function deleteCourse(id: string, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const held = await holders(tx, id)
      if (held.length) throw inUse(held)
      const [row] = await tx.delete(courses).where(eq(courses.id, id)).returning()
      if (!row) throw notFound()
      await recordAudit({ actorId: actor.id, action: 'course.deleted', entityType: 'course', entityId: id, before: view(row), ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export const COURSE_COLUMNS: readonly Column[] = [
  { key: 'code', header: 'Kode', example: 'MK01', text: true },
  { key: 'name', header: 'Nama', example: 'Food Production 1', note: 'Nama dalam bahasa Inggris.' },
  // Optional so a template from before it still imports; empty means no Bahasa Indonesia name yet
  { key: 'nameIndonesian', header: 'Nama (Bahasa Indonesia)', example: 'Produksi Makanan 1', optional: true, note: 'Boleh kosong, lalu diisi lewat Ubah.' },
  { key: 'sks', header: 'SKS', example: '3' },
  { key: 'weightKehadiran', header: 'Bobot Kehadiran', example: '20' },
  { key: 'weightTugas', header: 'Bobot Tugas', example: '10' },
  // Optional so a template from before Bobot Sikap still imports; empty with the other weights filled means 0
  { key: 'weightSikap', header: 'Bobot Sikap', example: '10', optional: true, note: 'Boleh kosong, artinya 0.' },
  { key: 'weightUjian', header: 'Bobot UAS', formerHeader: 'Bobot Ujian', example: '25' },
  { key: 'weightPraktik', header: 'Bobot Praktik', example: '35' },
]

const SKS_MESSAGE = 'SKS harus angka 1 sampai 20'
const WEIGHT_MESSAGE = 'Bobot harus angka 0 sampai 100'
const WeightCell = z.coerce.number(WEIGHT_MESSAGE).int(WEIGHT_MESSAGE).min(0, WEIGHT_MESSAGE).max(100, WEIGHT_MESSAGE).optional()
// Sikap is left out: it may stay empty (0) while the others are filled
const WEIGHT_CELLS = ['weightKehadiran', 'weightTugas', 'weightUjian', 'weightPraktik'] as const

const RowSchema = z.object({
  code: z.string().trim().toUpperCase().min(1).max(20),
  name: z.string().trim().min(1).max(200),
  nameIndonesian: z.string().trim().max(200).transform((v) => v || null).optional(),
  sks: z.coerce.number(SKS_MESSAGE).int(SKS_MESSAGE).min(1, SKS_MESSAGE).max(20, SKS_MESSAGE),
  weightKehadiran: WeightCell,
  weightTugas: WeightCell,
  weightSikap: WeightCell,
  weightPraktik: WeightCell,
  weightUjian: WeightCell,
}).superRefine((r, ctx) => {
  const given = WEIGHT_CELLS.filter((k) => r[k] !== undefined)
  if (given.length === 0 && r.weightSikap === undefined) return
  const blank = WEIGHT_CELLS.find((k) => r[k] === undefined)
  if (blank) return ctx.addIssue({ code: 'custom', path: [blank], message: 'Isi semua bobot atau kosongkan semuanya (Bobot Sikap boleh kosong, artinya 0)' })
  if (WEIGHT_CELLS.reduce((s, k) => s + r[k]!, 0) + (r.weightSikap ?? 0) !== 100) ctx.addIssue({ code: 'custom', path: ['weightUjian'], message: SUM_MESSAGE })
})

export async function importCourses(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, COURSE_COLUMNS, RowSchema)
  const header = (key: string) => COURSE_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  const seen = new Set<string>()
  const repeats = new Set<number>()
  for (const { row, values } of rows) {
    // readSheet gives every column, '' when empty
    const code = (values.code ?? '').trim().toUpperCase()
    if (!code) continue
    if (seen.has(code)) {
      extra.push({ row, column: header('code'), message: `Kode ${code} muncul lebih dari sekali` })
      repeats.add(row)
    }
    seen.add(code)
  }

  const existing = valid.length ? await db.select({ code: courses.code }).from(courses).where(inArray(courses.code, valid.map((v) => v.data.code))) : []
  const taken = new Set(existing.map((e) => e.code))
  for (const v of valid) if (taken.has(v.data.code) && !repeats.has(v.row)) extra.push({ row: v.row, column: header('code'), message: 'Kode mata kuliah sudah digunakan' })

  if (errors.length || extra.length) throw importFailed([...errors, ...extra], COURSE_COLUMNS)
  if (dryRun) return { imported: valid.length }

  try {
    await db.transaction(async (tx) => {
      await tx.insert(courses).values(valid.map(({ data: d }) => ({
        code: d.code,
        name: d.name,
        nameIndonesian: d.nameIndonesian ?? null,
        sks: d.sks,
        ...weightColumns(d.weightKehadiran === undefined
          ? DEFAULT_COURSE_WEIGHTS
          : { kehadiran: d.weightKehadiran, tugas: d.weightTugas!, sikap: d.weightSikap ?? 0, praktik: d.weightPraktik!, ujian: d.weightUjian! }),
      })))
      await recordAudit({ actorId: actor.id, action: 'course.imported', entityType: 'course', after: { count: valid.length }, ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
  return { imported: valid.length }
}
