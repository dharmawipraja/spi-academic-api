import { and, asc, eq, inArray, ne, notInArray } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Reason, StatusSince } from '../../lib/fields.ts'
import { witaDate } from '../../lib/time.ts'
import type { DbOrTx } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { jurusan } from '../jurusan/schema.ts'
import { graduationCandidates } from '../graduation/schema.ts'
import { assertPartner } from '../partners/service.ts'
import { StudentFilter, studentWhere } from './filter.ts'
import { CURRENT_STATUSES, MANUAL_STATUSES, studentProfiles, studentStatusEnum } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { anotherActive, assertLecturer, isAway, isDosen, keepsPlacement, mapPgError, placementKept, placementRequired, sameProgram } from './service.ts'

const Status = z.enum(MANUAL_STATUSES)

const Ids = z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Id tidak boleh ganda')
export const BulkTarget = z.union([z.object({ ids: Ids }).strict(), z.object({ filter: StudentFilter }).strict()])
export type BulkTarget = z.infer<typeof BulkTarget>

// The preview only counts, so it takes neither the reason nor the day
export const BulkStatusPreviewBody = z.object({ target: BulkTarget, status: Status }).openapi('BulkStatusPreviewBody')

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
  skipped: z.array(z.object({ nim: z.string(), name: z.string() })),
}).openapi('BulkStatusResult')
export type BulkStatusResult = z.infer<typeof BulkStatusResult>

// Ids that match nothing (or fall outside `scope`) are skipped, like rows a filter no longer matches
export async function targets(target: BulkTarget, tx: DbOrTx, lock: boolean, scope?: SQL) {
  const where = and('ids' in target ? inArray(studentProfiles.id, target.ids) : studentWhere(target.filter), scope)
  const q = tx
    .select({
      id: studentProfiles.id,
      userId: studentProfiles.userId,
      nim: studentProfiles.nim,
      name: users.name,
      status: studentProfiles.status,
      statusSince: studentProfiles.statusSince,
      alumniStatus: studentProfiles.alumniStatus,
      alumniSince: studentProfiles.alumniSince,
      workplace: studentProfiles.workplace,
      ojtPartnerId: studentProfiles.ojtPartnerId,
      supervisorId: studentProfiles.supervisorId,
      jurusanId: studentProfiles.jurusanId,
      level: studentProfiles.level,
    })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
    .where(where)
    .orderBy(asc(studentProfiles.id))
  return lock ? q.for('no key update', { of: studentProfiles }) : q
}

export async function previewBulkStatus(body: z.infer<typeof BulkStatusPreviewBody>): Promise<z.infer<typeof BulkStatusPreview>> {
  const rows = await targets(body.target, db, false)
  return {
    total: rows.length,
    byStatus: studentStatusEnum.enumValues
      .map((status) => ({ status, count: rows.filter((r) => r.status === status).length }))
      .filter((s) => s.count > 0),
    changing: rows.filter((r) => r.status !== 'lulus' && r.status !== body.status).length,
  }
}

export async function applyBulkStatus(body: BulkStatusBody, actor: Actor): Promise<BulkStatusResult> {
  try {
    return await applyInTransaction(body, actor)
  } catch (err) {
    throw mapPgError(err)
  }
}

async function applyInTransaction(body: BulkStatusBody, actor: Actor): Promise<BulkStatusResult> {
  return db.transaction(async (tx) => {
    const rows = await targets(body.target, tx, true)
    // A Lulus status is set by the laporan upload and never by hand
    const skipped = rows.filter((r) => r.status === 'lulus').map((r) => ({ nim: r.nim, name: r.name }))
    const changing = rows.filter((r) => r.status !== 'lulus' && r.status !== body.status)
    if (!changing.length) return { changed: 0, skipped }

    if ((CURRENT_STATUSES as readonly StudentStatus[]).includes(body.status)) {
      const perUser = new Map<string, number>()
      // Lulus rows are skipped above, so they never become one of the person's current rows
      for (const r of rows) if (r.status !== 'lulus') perUser.set(r.userId, (perUser.get(r.userId) ?? 0) + 1)
      const outside = await tx
        .select({ userId: studentProfiles.userId })
        .from(studentProfiles)
        .where(and(inArray(studentProfiles.userId, changing.map((r) => r.userId)), inArray(studentProfiles.status, [...CURRENT_STATUSES]), notInArray(studentProfiles.id, rows.map((r) => r.id))))
      const blocked = new Set(outside.map((o) => o.userId))
      const nims = changing.filter((r) => blocked.has(r.userId) || perUser.get(r.userId)! > 1).map((r) => r.nim).sort()
      if (nims.length) throw anotherActive({ nims })
    }

    // One record per program unless they left it: a Keluar record brought back may meet the person's finished (Lulus)
    // record of that program. The database refuses it too; this names who.
    const back = changing.filter((r) => r.status === 'keluar')
    if (body.status !== 'keluar' && back.length) {
      const held = await tx
        .select({ userId: studentProfiles.userId, jurusanId: studentProfiles.jurusanId, level: studentProfiles.level })
        .from(studentProfiles)
        // Only the rows that change are left out: a Lulus or unchanged row in the selection still holds its program
        .where(and(inArray(studentProfiles.userId, back.map((r) => r.userId)), ne(studentProfiles.status, 'keluar'), notInArray(studentProfiles.id, changing.map((r) => r.id))))
      const nims = back.filter((r) => held.some((h) => h.userId === r.userId && h.jurusanId === r.jurusanId && h.level === r.level)).map((r) => r.nim).sort()
      if (nims.length) throw sameProgram({ nims })
    }

    // Magang starts with a place and a pembimbing: Mulai magang sets them, this only takes students who have both
    if (body.status === 'training') {
      const nims = changing.filter((r) => !r.ojtPartnerId || !r.supervisorId).map((r) => r.nim).sort()
      if (nims.length) throw placementRequired({ nims })
      // Share-locked in id order, for the same reason as assertLecturer: a deactivation waits for this, or this sees it
      const supervisors = [...new Set(changing.map((r) => r.supervisorId!))]
      await tx.select({ id: users.id }).from(users).where(inArray(users.id, supervisors)).orderBy(asc(users.id)).for('share')
      const active = new Set((await tx.select({ id: users.id }).from(users).where(and(inArray(users.id, supervisors), isDosen))).map((u) => u.id))
      const gone = changing.filter((r) => !active.has(r.supervisorId!)).map((r) => r.nim).sort()
      if (gone.length) throw new AppError(400, 'NOT_A_LECTURER', 'Dosen pembimbing mahasiswa ini sudah tidak aktif. Ganti pembimbingnya dulu.', { nims: gone })
    }

    const next = { status: body.status, statusSince: body.since ?? witaDate(new Date()), statusReason: isAway(body.status) ? body.reason! : null }
    await tx.update(studentProfiles).set({ ...next, updatedAt: new Date() }).where(inArray(studentProfiles.id, changing.map((r) => r.id)))
    // A student who has left can't sign in, so the sessions they still hold end here
    if (body.status === 'keluar') for (const userId of new Set(changing.map((r) => r.userId))) await revokeUserSessions(userId, {}, tx)
    for (const r of changing) {
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: r.id, before: { status: r.status }, after: next, ip: actor.ip }, tx)
    }
    return { changed: changing.length, skipped }
  })
}

// The tempat OJT is one of the partners (mitra)
const OjtPartnerId = z.uuid().nullable()

// A field left out stays as it is; null clears it, which a student in Training or already Lulus refuses.
// startTraining: only In house students are changed, and they become Training, so both fields must be filled.
export const BulkPlacementBody = z.object({
  target: BulkTarget,
  ojtPartnerId: OjtPartnerId.optional(),
  supervisorId: z.uuid().nullable().optional(),
  startTraining: z.boolean().optional(),
  // The day magang started, for startTraining; today when left out
  since: StatusSince.optional(),
})
  .refine((b) => b.ojtPartnerId !== undefined || b.supervisorId !== undefined, 'Isi tempat OJT atau dosen pembimbing')
  .refine((b) => !b.startTraining || (!!b.ojtPartnerId && !!b.supervisorId), 'Mulai magang perlu tempat OJT dan dosen pembimbing')
  .openapi('BulkPlacementBody')

// A dosen only sets the tempat OJT, of their own students; the pembimbing is Staf Akademik's choice
export const SupervisedPlacementBody = z.object({ ids: Ids, ojtPartnerId: OjtPartnerId }).openapi('SupervisedPlacementBody')

export const BulkPlacementResult = z.object({ changed: z.number().int() }).openapi('BulkPlacementResult')

type Placement = { status?: StudentStatus; ojtPartnerId?: string | null; supervisorId?: string | null }

/**
 * Sets the tempat OJT and/or pembimbing. `startTraining` limits it to In house students and makes them Training.
 * `supervisorOf` limits it to that dosen's students in Training.
 */
export async function applyBulkPlacement(
  target: BulkTarget,
  input: Omit<Placement, 'status'> & { startTraining?: boolean; since?: string },
  actor: Actor,
  supervisorOf?: string,
): Promise<{ changed: number }> {
  const next: Placement = {}
  // In house to Training keeps the profile current, so the one-current-profile rule can't break here
  if (input.startTraining) next.status = 'training'
  if (input.ojtPartnerId !== undefined) next.ojtPartnerId = input.ojtPartnerId
  if (input.supervisorId !== undefined) next.supervisorId = input.supervisorId
  const keys = Object.keys(next) as (keyof Placement)[]
  const scope = and(
    input.startTraining ? eq(studentProfiles.status, 'in_house') : undefined,
    supervisorOf ? and(eq(studentProfiles.supervisorId, supervisorOf), eq(studentProfiles.status, 'training')) : undefined,
  )
  return db.transaction(async (tx) => {
    if (next.ojtPartnerId) await assertPartner(tx, next.ojtPartnerId)
    if (next.supervisorId) await assertLecturer(tx, next.supervisorId)
    const rows = await targets(target, tx, true, scope)
    if (next.ojtPartnerId === null || next.supervisorId === null) {
      const nims = rows.filter((r) => keepsPlacement(r.status) && keys.some((k) => next[k] === null && r[k] !== null)).map((r) => r.nim).sort()
      if (nims.length) throw placementKept({ nims })
    }
    const changing = rows.filter((r) => keys.some((k) => r[k] !== next[k]))
    if (!changing.length) return { changed: 0 }

    const since = next.status ? { statusSince: input.since ?? witaDate(new Date()) } : undefined
    await tx.update(studentProfiles).set({ ...next, ...since, updatedAt: new Date() }).where(inArray(studentProfiles.id, changing.map((r) => r.id)))
    for (const r of changing) {
      const changed = keys.filter((k) => r[k] !== next[k])
      // The day magang started is kept with the status: it becomes the Training date Batalkan lulus puts back
      await recordAudit({
        actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: r.id,
        before: { ...Object.fromEntries(changed.map((k) => [k, r[k]])), ...(since ? { statusSince: r.statusSince } : {}) },
        after: { ...Object.fromEntries(changed.map((k) => [k, next[k]])), ...since }, ip: actor.ip,
      }, tx)
    }
    return { changed: changing.length }
  })
}
