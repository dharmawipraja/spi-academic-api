import { count, desc, eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { terms } from './schema.ts'

// Which semesters are over is read from the active one, so what depends on it waits while none is active
export const noActiveTerm = (message: string) => new AppError(409, 'NO_ACTIVE_TERM', message)

export const Term = z
  .object({ id: z.string(), academicYear: z.number().int(), kind: z.enum(['ganjil', 'genap']), name: z.string(), isActive: z.boolean() })
  .openapi('Term')
export type Term = z.infer<typeof Term>

const notFound = () => new AppError(404, 'TERM_NOT_FOUND', 'Semester tidak ditemukan')
const exists = () => new AppError(409, 'TERM_EXISTS', 'Semester ini sudah ada')

// The active semester, share-locked until the transaction ends, so it stays active while a run depends on it. A read
// that waited on an Aktifkan finds the old row no longer active and can't see the new one yet (Postgres re-checks the
// locked row only), so one more read, with a fresh snapshot, sees the semester that was just activated.
export async function lockActiveTerm(tx: DbOrTx): Promise<typeof terms.$inferSelect | undefined> {
  const read = () => tx.select().from(terms).where(eq(terms.isActive, true)).for('share')
  const [active] = await read()
  return active ?? (await read())[0]
}

// Terms in time order: ganjil comes before genap of the same academic year
export const termRank = (t: { academicYear: number; kind: string }): number => t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0)

export const termView = (r: typeof terms.$inferSelect): Term => ({
  id: r.id,
  academicYear: r.academicYear,
  kind: r.kind,
  name: `${r.kind === 'ganjil' ? 'Ganjil' : 'Genap'} ${r.academicYear}/${r.academicYear + 1}`,
  isActive: r.isActive,
})

// Year descending, then genap before ganjil (enum order is ganjil, genap)
export async function listTerms(q: { page: number; pageSize: number }) {
  const [{ total }] = await db.select({ total: count() }).from(terms)
  const rows = await db.select().from(terms).orderBy(desc(terms.academicYear), desc(terms.kind)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(termView), page: q.page, pageSize: q.pageSize, total }
}

export async function createTerm(input: { academicYear: number; kind: 'ganjil' | 'genap' }, actor: Actor): Promise<Term> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(terms).values(input).returning()
      await recordAudit({ actorId: actor.id, action: 'term.created', entityType: 'term', entityId: row.id, after: input, ip: actor.ip }, tx)
      return termView(row)
    })
  } catch (err) {
    throw pgError(err).code === '23505' ? exists() : err
  }
}

export async function activateTerm(id: string, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    const [target] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
    if (!target) throw notFound()
    // Lock the active row so a concurrent activation finishes first and our UPDATE sees its result
    const [active] = await tx.select({ id: terms.id }).from(terms).where(eq(terms.isActive, true)).for('update')
    // Deactivate first: terms_one_active is checked per statement
    await tx.update(terms).set({ isActive: false, updatedAt: new Date() }).where(eq(terms.isActive, true))
    const [row] = await tx.update(terms).set({ isActive: true, updatedAt: new Date() }).where(eq(terms.id, id)).returning()
    await recordAudit({ actorId: actor.id, action: 'term.activated', entityType: 'term', entityId: id, before: { activeTermId: active?.id ?? null }, after: { activeTermId: id }, ip: actor.ip }, tx)
    return termView(row)
  })
}

// Leaves no active term; KRS and Mengajar already show nothing then, as on a fresh install
export async function deactivateTerm(id: string, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    const [target] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
    if (!target) throw notFound()
    if (!target.isActive) return termView(target)
    const [row] = await tx.update(terms).set({ isActive: false, updatedAt: new Date() }).where(eq(terms.id, id)).returning()
    await recordAudit({ actorId: actor.id, action: 'term.deactivated', entityType: 'term', entityId: id, before: { activeTermId: id }, after: { activeTermId: null }, ip: actor.ip }, tx)
    return termView(row)
  })
}

export async function deleteTerm(id: string, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
      if (!row) throw notFound()
      if (row.isActive) throw new AppError(400, 'TERM_ACTIVE', 'Semester aktif tidak dapat dihapus')
      await tx.delete(terms).where(eq(terms.id, id))
      await recordAudit({ actorId: actor.id, action: 'term.deleted', entityType: 'term', entityId: id, before: termView(row), ip: actor.ip }, tx)
    })
  } catch (err) {
    throw pgError(err).code === '23503' ? new AppError(409, 'TERM_IN_USE', 'Semester sudah memiliki kelas kuliah') : err
  }
}
