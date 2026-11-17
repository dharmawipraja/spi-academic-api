import { and, asc, eq, inArray, notInArray } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { Reason, StatusSince } from '../../lib/fields.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { DbOrTx } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { jurusan } from '../jurusan/schema.ts'
import { graduationCandidates } from '../graduation/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { endMagangForStatus } from '../magang/service.ts'
import { StudentFilter, studentWhere } from './filter.ts'
import { CURRENT_STATUSES, MANUAL_STATUSES, studentProfiles, studentStatusEnum, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { anotherActive, beforeMagangStart, isAway, isFinal, mapPgError, useMulaiMagang } from './service.ts'

const Status = z.enum(MANUAL_STATUSES)

const Ids = z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Id tidak boleh ganda')
export const BulkTarget = z.union([z.object({ ids: Ids }).strict(), z.object({ filter: StudentFilter }).strict()])
export type BulkTarget = z.infer<typeof BulkTarget>

// The preview only counts, so it takes neither the reason nor the day
export const BulkStatusPreviewBody = z.object({ target: BulkTarget, status: Status }).strict().openapi('BulkStatusPreviewBody')

export const BulkStatusBody = BulkStatusPreviewBody.extend({
  // Why, for Cuti and Keluar; not kept for the other statuses
  reason: Reason.optional(),
  // The WITA day the status began; today when left out
  since: StatusSince.optional(),
})
  .refine((b) => !isAway(b.status) || !!b.reason, { message: 'Alasan wajib diisi untuk status Cuti dan Keluar', path: ['reason'] })
  .openapi('BulkStatusBody')
export type BulkStatusBody = z.infer<typeof BulkStatusBody>

export const BulkStatusPreview = z.object({
  total: z.number().int(),
  byStatus: z.array(z.object({ status: z.enum(studentStatusEnum.enumValues), count: z.number().int() })),
  changing: z.number().int(),
}).openapi('BulkStatusPreview')

export const BulkStatusResult = z.object({
  changed: z.number().int(),
  // Lulus and Naik program carry no reason; SEDANG_MAGANG is a Training student kept from In house (Selesai magang does that)
  skipped: z.array(z.object({ nim: z.string(), name: z.string(), reason: z.enum(['SEDANG_MAGANG']).optional() })),
}).openapi('BulkStatusResult')
export type BulkStatusResult = z.infer<typeof BulkStatusResult>

// Training goes back to In house only through Selesai magang
const sedangMagang = (r: { status: StudentStatus }, to: StudentStatus) => r.status === 'training' && to === 'in_house'
// Lulus and Naik program are never set or changed by hand
const changes = (r: { status: StudentStatus }, to: StudentStatus) => !isFinal(r.status) && r.status !== to && !sedangMagang(r, to)

// Ids that match nothing (or fall outside `scope`) are skipped, like rows a filter no longer matches
export async function targets(target: BulkTarget, tx: DbOrTx, lock: boolean, scope?: SQL) {
  const where = and('ids' in target ? inArray(studentProfiles.id, target.ids) : studentWhere(target.filter), scope)
  const q = tx
    .select({
      id: studentProfiles.id,
      studentId: studentProfiles.studentId,
      userId: students.userId,
      nim: students.nim,
      name: users.name,
      status: studentProfiles.status,
      statusSince: studentProfiles.statusSince,
      alumniStatus: studentProfiles.alumniStatus,
      alumniSince: studentProfiles.alumniSince,
      workplace: studentProfiles.workplace,
      jurusanId: studentProfiles.jurusanId,
      level: studentProfiles.level,
    })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .where(where)
    .orderBy(asc(studentProfiles.id))
  return lock ? q.for('no key update', { of: studentProfiles }) : q
}

// Counts what applyBulkStatus would do: it refuses Training as a target and leaves a Training student going to In house
export async function previewBulkStatus(body: z.infer<typeof BulkStatusPreviewBody>): Promise<z.infer<typeof BulkStatusPreview>> {
  if (body.status === 'training') throw useMulaiMagang()
  const rows = await targets(body.target, db, false)
  return {
    total: rows.length,
    byStatus: studentStatusEnum.enumValues
      .map((status) => ({ status, count: rows.filter((r) => r.status === status).length }))
      .filter((s) => s.count > 0),
    changing: rows.filter((r) => changes(r, body.status)).length,
  }
}

export async function applyBulkStatus(body: BulkStatusBody, actor: Actor): Promise<BulkStatusResult> {
  if (body.status === 'training') throw useMulaiMagang()
  try {
    return await applyInTransaction(body, actor)
  } catch (err) {
    throw mapPgError(err)
  }
}

async function applyInTransaction(body: BulkStatusBody, actor: Actor): Promise<BulkStatusResult> {
  return db.transaction(async (tx) => {
    const rows = await targets(body.target, tx, true)
    // Two entries of one student share the NIM: named once
    const named = (left: typeof rows, reason?: 'SEDANG_MAGANG') => [...new Map(left.map((r) => [r.nim, { nim: r.nim, name: r.name, ...(reason && { reason }) }])).values()]
    const skipped = [...named(rows.filter((r) => isFinal(r.status))), ...named(rows.filter((r) => sedangMagang(r, body.status)), 'SEDANG_MAGANG')]
    const changing = rows.filter((r) => changes(r, body.status))
    if (!changing.length) return { changed: 0, skipped }

    if ((CURRENT_STATUSES as readonly StudentStatus[]).includes(body.status)) {
      const perStudent = new Map<string, number>()
      // Lulus and Naik program rows are skipped above, so they never become one of the student's current rows
      for (const r of rows) if (!isFinal(r.status)) perStudent.set(r.studentId, (perStudent.get(r.studentId) ?? 0) + 1)
      const outside = await tx
        .select({ studentId: studentProfiles.studentId })
        .from(studentProfiles)
        .where(and(inArray(studentProfiles.studentId, changing.map((r) => r.studentId)), inArray(studentProfiles.status, [...CURRENT_STATUSES]), notInArray(studentProfiles.id, rows.map((r) => r.id))))
      const blocked = new Set(outside.map((o) => o.studentId))
      // Two programs of one student share the NIM: named once
      const nims = [...new Set(changing.filter((r) => blocked.has(r.studentId) || perStudent.get(r.studentId)! > 1).map((r) => r.nim))].sort()
      if (nims.length) throw anotherActive({ nims })
    }

    const next = { status: body.status, statusSince: body.since ?? witaDate(new Date()), statusReason: isAway(body.status) ? body.reason! : null }
    // Out of Training to Cuti or Keluar: each magang ends as Berhenti on the status day
    const stopping = changing.filter((r) => r.status === 'training')
    // Every student whose current place began after the day is named, not only the first; the check throws before it writes
    const early: string[] = []
    for (const r of stopping) {
      try {
        await endMagangForStatus(tx, r.id, next.statusSince)
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'BEFORE_MAGANG_START')) throw err
        early.push(r.nim)
      }
    }
    if (early.length) throw beforeMagangStart(undefined, { nims: [...new Set(early)].sort() })
    await tx.update(studentProfiles).set({ ...next, updatedAt: new Date() }).where(inArray(studentProfiles.id, changing.map((r) => r.id)))
    // A student who has left can't sign in, so the sessions they still hold end here
    if (body.status === 'keluar') for (const userId of new Set(changing.map((r) => r.userId))) await revokeUserSessions(userId, {}, tx)
    for (const r of changing) {
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: r.id, before: { status: r.status }, after: { ...next, ...(r.status === 'training' && { magang: 'berhenti' }) }, ip: actor.ip }, tx)
    }
    return { changed: changing.length, skipped }
  })
}
