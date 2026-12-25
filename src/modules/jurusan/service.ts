import { and, asc, count, eq, inArray, not } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../db/errors.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { curriculumPackages, packageFilledSql } from '../curriculum/schema.ts'
import { jurusan } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

export const Jurusan = z.object({ id: z.string(), code: z.string(), name: z.string(), nameIndonesian: z.string().nullable() }).openapi('Jurusan')
export type Jurusan = z.infer<typeof Jurusan>

const notFound = () => new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
const codeTaken = () => new AppError(409, 'JURUSAN_CODE_TAKEN', 'Kode jurusan sudah digunakan')
const inUse = () => new AppError(409, 'JURUSAN_IN_USE', 'Jurusan masih dipakai oleh kelas, kurikulum atau mahasiswa')

const view = (r: typeof jurusan.$inferSelect): Jurusan => ({ id: r.id, code: r.code, name: r.name, nameIndonesian: r.nameIndonesian })

// The unique index on code answers a taken code, racing or not; the foreign key guards deletes
const mapPgError = (err: unknown): unknown => {
  const { code } = pgError(err)
  return code === '23505' ? codeTaken() : code === '23503' ? inUse() : err
}

/** The ids of the jurusan an import's rows name, by code; a code with no jurusan is missing from the map */
export async function jurusanIdsByCode(codes: string[]): Promise<Map<string, string>> {
  const rows = codes.length ? await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan).where(inArray(jurusan.code, [...new Set(codes)])) : []
  return new Map(rows.map((j) => [j.code, j.id]))
}

export async function listJurusan(q: { page: number; pageSize: number }) {
  const { total } = firstRow(await db.select({ total: count() }).from(jurusan))
  const rows = await db.select().from(jurusan).orderBy(asc(jurusan.code)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

export async function createJurusan(input: { code: string; name: string; nameIndonesian?: string | null }, actor: Actor): Promise<Jurusan> {
  try {
    return await db.transaction(async (tx) => {
      const row = firstRow(await tx.insert(jurusan).values(input).returning())
      await recordAudit({ actorId: actor.id, action: 'jurusan.created', entityType: 'jurusan', entityId: row.id, after: input, ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function updateJurusan(id: string, patch: { code?: string; name?: string; nameIndonesian?: string | null }, actor: Actor): Promise<Jurusan> {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(jurusan).where(eq(jurusan.id, id)).for('update')
      if (!current) throw notFound()
      const keys = (['code', 'name', 'nameIndonesian'] as const).filter((k) => patch[k] !== undefined && patch[k] !== current[k])
      if (!keys.length) return view(current)
      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = Object.fromEntries(keys.map((k) => [k, patch[k]]))
      const row = firstRow(await tx.update(jurusan).set({ ...after, updatedAt: new Date() }).where(eq(jurusan.id, id)).returning())
      await recordAudit({ actorId: actor.id, action: 'jurusan.updated', entityType: 'jurusan', entityId: id, before, after, ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function deleteJurusan(id: string, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      // Locked first, as saving a kurikulum locks it, so the two wait for each other in one order
      await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, id)).for('update')
      // The rows its emptied kurikulum semesters keep; one with mata kuliah still refuses the delete
      await tx.delete(curriculumPackages).where(and(eq(curriculumPackages.jurusanId, id), not(packageFilledSql)))
      const [row] = await tx.delete(jurusan).where(eq(jurusan.id, id)).returning()
      if (!row) throw notFound()
      await recordAudit({ actorId: actor.id, action: 'jurusan.deleted', entityType: 'jurusan', entityId: id, before: view(row), ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
