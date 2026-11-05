import { and, asc, eq, inArray, notInArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { StudentFilter, studentWhere } from './filter.ts'
import { CURRENT_STATUSES, studentProfiles, studentStatusEnum } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { anotherActive, mapPgError } from './service.ts'

const Status = z.enum(studentStatusEnum.enumValues)

export const BulkStatusBody = z.object({
  target: z.union([
    z.object({ ids: z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Id tidak boleh ganda') }).strict(),
    z.object({ filter: StudentFilter }).strict(),
  ]),
  status: Status,
}).openapi('BulkStatusBody')
export type BulkStatusBody = z.infer<typeof BulkStatusBody>

export const BulkStatusPreview = z.object({
  total: z.number().int(),
  byStatus: z.array(z.object({ status: Status, count: z.number().int() })),
  changing: z.number().int(),
}).openapi('BulkStatusPreview')

export const BulkStatusResult = z.object({ changed: z.number().int() }).openapi('BulkStatusResult')

// Ids that match nothing are skipped, like rows a filter no longer matches
async function targets(body: BulkStatusBody, tx: DbOrTx, lock: boolean) {
  const where = 'ids' in body.target ? inArray(studentProfiles.id, body.target.ids) : studentWhere(body.target.filter)
  const q = tx
    .select({ id: studentProfiles.id, userId: studentProfiles.userId, nim: studentProfiles.nim, status: studentProfiles.status })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(where)
    .orderBy(asc(studentProfiles.id))
  return lock ? q.for('no key update', { of: studentProfiles }) : q
}

export async function previewBulkStatus(body: BulkStatusBody): Promise<z.infer<typeof BulkStatusPreview>> {
  const rows = await targets(body, db, false)
  return {
    total: rows.length,
    byStatus: studentStatusEnum.enumValues
      .map((status) => ({ status, count: rows.filter((r) => r.status === status).length }))
      .filter((s) => s.count > 0),
    changing: rows.filter((r) => r.status !== body.status).length,
  }
}

export async function applyBulkStatus(body: BulkStatusBody, actor: Actor): Promise<{ changed: number }> {
  try {
    return await applyInTransaction(body, actor)
  } catch (err) {
    throw mapPgError(err)
  }
}

async function applyInTransaction(body: BulkStatusBody, actor: Actor): Promise<{ changed: number }> {
  return db.transaction(async (tx) => {
    const rows = await targets(body, tx, true)
    const changing = rows.filter((r) => r.status !== body.status)
    if (!changing.length) return { changed: 0 }

    if ((CURRENT_STATUSES as readonly StudentStatus[]).includes(body.status)) {
      const perUser = new Map<string, number>()
      for (const r of rows) perUser.set(r.userId, (perUser.get(r.userId) ?? 0) + 1)
      const outside = await tx
        .select({ userId: studentProfiles.userId })
        .from(studentProfiles)
        .where(and(inArray(studentProfiles.userId, changing.map((r) => r.userId)), inArray(studentProfiles.status, [...CURRENT_STATUSES]), notInArray(studentProfiles.id, rows.map((r) => r.id))))
      const blocked = new Set(outside.map((o) => o.userId))
      const nims = changing.filter((r) => blocked.has(r.userId) || perUser.get(r.userId)! > 1).map((r) => r.nim).sort()
      if (nims.length) throw anotherActive({ nims })
    }

    await tx.update(studentProfiles).set({ status: body.status, updatedAt: new Date() }).where(inArray(studentProfiles.id, changing.map((r) => r.id)))
    for (const r of changing) {
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: r.id, before: { status: r.status }, after: { status: body.status }, ip: actor.ip }, tx)
    }
    return { changed: changing.length }
  })
}
