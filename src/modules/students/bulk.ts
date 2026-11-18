import { and, asc, eq, inArray } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { Reason, StatusSince } from '../../lib/fields.ts'
import { Skip } from '../../lib/skip.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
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
import { addPeriod } from './periods.ts'
import { CURRENT_STATUSES, MANUAL_STATUSES, STUDENT_STATUS_LABELS, currentPeriods, statusPeriods, studentProfiles, studentStatusEnum, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { isAway, isFinal, mapPgError, useMulaiMagang } from './service.ts'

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

// changedIds: the program entries changed. A skip's reason is STATUS_LOCKED (Lulus or Naik program), SEDANG_MAGANG (Training
// kept from In house), ANOTHER_PROFILE_ACTIVE (another entry of the student studies), PERIOD_DATE (the day is before the
// current status began) or BEFORE_MAGANG_START (before a Training student's current place began).
export const BulkStatusResult = z.object({ changed: z.number().int(), changedIds: z.array(z.string()), skipped: z.array(Skip) }).openapi('BulkStatusResult')
export type BulkStatusResult = z.infer<typeof BulkStatusResult>

// Training goes back to In house only through Kembali dari tempat magang
const sedangMagang = (r: { status: StudentStatus }, to: StudentStatus) => r.status === 'training' && to === 'in_house'
// Lulus and Naik program are never set or changed by hand
const changes = (r: { status: StudentStatus }, to: StudentStatus) => !isFinal(r.status) && r.status !== to && !sedangMagang(r, to)

const selectTargets = (tx: DbOrTx) =>
  tx
    .select({
      id: studentProfiles.id,
      studentId: studentProfiles.studentId,
      userId: students.userId,
      nim: students.nim,
      name: users.name,
      status: currentPeriods.status,
      statusSince: currentPeriods.since,
      // A Training student's current place began on this day
      placeSince: latestMagang.placeSince,
      // The latest magang's end: Mulai magang can't start before it
      magangEndedOn: latestMagang.endedOn,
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
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))

// Ids that match nothing (or fall outside `scope`) are skipped, like rows a filter no longer matches
export async function targets(target: BulkTarget, tx: DbOrTx, lock: boolean, scope?: SQL) {
  const where = and('ids' in target ? inArray(studentProfiles.id, target.ids) : studentWhere(target.filter), scope)
  const q = selectTargets(tx).where(where).orderBy(asc(studentProfiles.id))
  if (!lock) return q
  const locked = await q.for('no key update', { of: studentProfiles })
  // The status is in status_periods, which a lock that waited doesn't read again: read the rows again now they are ours,
  // under the same filter, so one that stopped matching meanwhile is left out
  return locked.length ? selectTargets(tx).where(and(inArray(studentProfiles.id, locked.map((r) => r.id)), where)).orderBy(asc(studentProfiles.id)) : []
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
    const since = body.since ?? witaDate(new Date())
    const reason = isAway(body.status) ? body.reason! : null
    const studies = (CURRENT_STATUSES as readonly StudentStatus[]).includes(body.status)
    // The entry each student studies in now; the rows change in turn against it, as a student studies one program at a time
    const studying = new Map(rows.length ? (await tx.select({ studentId: statusPeriods.studentId, profileId: statusPeriods.studentProfileId }).from(statusPeriods)
      .where(and(inArray(statusPeriods.studentId, rows.map((r) => r.studentId)), eq(statusPeriods.current, true), inArray(statusPeriods.status, [...CURRENT_STATUSES]))))
      .map((p) => [p.studentId, p.profileId]) : [])
    // Every skip is decided by a check before anything is written for that student
    const skipOf = (r: (typeof rows)[number]): Omit<Skip, 'id' | 'nim' | 'name'> | null => {
      if (isFinal(r.status)) return { reason: 'STATUS_LOCKED', message: `Sudah ${STUDENT_STATUS_LABELS[r.status]}, jadi statusnya tidak diubah lewat Ubah status.` }
      if (sedangMagang(r, body.status)) return { reason: 'SEDANG_MAGANG', message: 'Sedang magang. Catat Kembali dari tempat magang di bagian Magang, bukan lewat Ubah status.' }
      const holder = studying.get(r.studentId)
      if (studies && holder && holder !== r.id) return { reason: 'ANOTHER_PROFILE_ACTIVE', message: 'Sudah punya data program lain yang In house, Training atau Cuti. Ubah status data itu dulu.' }
      // A Training student's place began on or after the period, so this says the later of the two days
      if (r.status === 'training' && r.placeSince && since < r.placeSince) return { reason: 'BEFORE_MAGANG_START', message: `Tempat magangnya sekarang mulai ${formatTanggal(r.placeSince)}. Pilih tanggal pada atau setelahnya.` }
      if (r.statusSince && since < r.statusSince) return { reason: 'PERIOD_DATE', message: `Statusnya sekarang sejak ${formatTanggal(r.statusSince)}. Pilih tanggal pada atau setelahnya.` }
      return null
    }
    const skipped: Skip[] = []
    const changing: typeof rows = []
    for (const r of rows) {
      if (r.status === body.status) continue
      const skip = skipOf(r)
      if (skip) {
        skipped.push({ id: r.id, nim: r.nim, name: r.name, ...skip })
        continue
      }
      // Out of Training to Cuti or Keluar: the magang ends as Berhenti on the status day, which begins the new period
      const magangId = r.status === 'training' ? await endMagangForStatus(tx, r.id, since) : undefined
      await addPeriod(tx, r.id, { status: body.status, startedOn: since, reason, magangId })
      if (studies) studying.set(r.studentId, r.id)
      else if (studying.get(r.studentId) === r.id) studying.delete(r.studentId)
      changing.push(r)
    }
    // A student who has left can't sign in, so the sessions they still hold end here
    if (body.status === 'keluar') for (const userId of new Set(changing.map((r) => r.userId))) await revokeUserSessions(userId, {}, tx)
    for (const r of changing) {
      await recordAudit({
        actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: r.id, before: { status: r.status, statusSince: r.statusSince },
        after: { status: body.status, statusSince: since, statusReason: reason, ...(r.status === 'training' && { magang: 'berhenti' }) }, ip: actor.ip,
      }, tx)
    }
    return { changed: changing.length, changedIds: changing.map((r) => r.id), skipped }
  })
}
