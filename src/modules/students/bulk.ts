import { and, asc, eq, inArray, sql } from 'drizzle-orm'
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
import { wisudaRecords } from '../graduation/schema.ts'
import { lulusUndoNameOf, wisudaStatus } from '../graduation/words.ts'
import { latestMagang } from '../magang/schema.ts'
import { partners } from '../partners/schema.ts'
import { StudentFilter, studentWhere } from './filter.ts'
import { addStep, statusRefusal } from './periods.ts'
import { lockOpenKelas } from './classes.ts'
import type { StatusRefusal } from './periods.ts'
import { CURRENT_STATUSES, MANUAL_STATUSES, currentPeriods, statusPeriods, studentProfiles, studentStatusEnum, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { beforePlaceStart, isAway, mapPgError, useMulaiMagang } from './service.ts'

const Status = z.enum(MANUAL_STATUSES)

export const Ids = z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Mahasiswa yang sama dipilih dua kali.')
export const BulkTarget = z.union([z.object({ ids: Ids }).strict(), z.object({ filter: StudentFilter }).strict()])
export type BulkTarget = z.infer<typeof BulkTarget>

// The preview takes the apply's day, so it names the same skips and counts what the apply will change (ruling R6). The
// reason may still be empty while staff type it: it decides no skip.
export const BulkStatusPreviewBody = z.object({
  target: BulkTarget,
  status: Status,
  // Why, for Cuti and Keluar; not kept for the other statuses
  reason: Reason.optional(),
  // The WITA day the status began; today when left out
  since: StatusSince.optional(),
}).strict().openapi('BulkStatusPreviewBody')

export const BulkStatusBody = BulkStatusPreviewBody
  .refine((b) => !isAway(b.status) || !!b.reason, { message: 'Alasan wajib diisi untuk status Cuti dan Keluar', path: ['reason'] })
  .openapi('BulkStatusBody')
export type BulkStatusBody = z.infer<typeof BulkStatusBody>

// changing and skipped are what the apply with the same body would answer as changed and skipped, read without locks
export const BulkStatusPreview = z.object({
  total: z.number().int(),
  byStatus: z.array(z.object({ status: z.enum(studentStatusEnum.enumValues), count: z.number().int() })),
  changing: z.number().int(),
  skipped: z.array(Skip),
}).openapi('BulkStatusPreview')

// changedIds: the program entries changed. A skip's reason is STATUS_LOCKED (Lulus or Naik program), SEDANG_MAGANG (Training
// kept from In house), ANOTHER_PROFILE_ACTIVE (another entry of the student studies), PERIOD_DATE (the day is before the
// current status began) or BEFORE_MAGANG_START (before a Training student's current place began).
export const BulkStatusResult = z.object({ changed: z.number().int(), changedIds: z.array(z.string()), skipped: z.array(Skip) }).openapi('BulkStatusResult')
export type BulkStatusResult = z.infer<typeof BulkStatusResult>

// `wisuda`: the filter reads the wisuda word, so the view is joined (it is left out otherwise: it selects nothing here)
const selectTargets = (tx: DbOrTx, wisuda: boolean) => {
  const q = tx
    .select({
      id: studentProfiles.id,
      studentId: studentProfiles.studentId,
      userId: students.userId,
      nim: students.nim,
      name: users.name,
      status: currentPeriods.status,
      statusSince: currentPeriods.since,
      // A Training student's current place, and the day it began
      placeName: partners.name,
      placeSince: latestMagang.placeSince,
      // The latest magang's end: Mulai magang can't start before it, nor at all after a Kembali (unless its nilai magang failed)
      magangEndedOn: latestMagang.endedOn,
      magangEndedAs: latestMagang.endedAs,
      laporanIn: sql<boolean>`${latestMagang.laporanDriveId} is not null`,
      // Its nilai magang is below the pass mark: the student repeats magang, so Mulai magang is open again (owner, 2026-11-28)
      magangFailed: sql<boolean>`coalesce((select m.magang_score <= 0 from magang m where m.id = ${latestMagang.magangId}), false)`,
      // The step that made a Lulus entry Lulus: the Urungkan that takes it back
      lulusVia: wisudaRecords.lulusVia,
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
    .leftJoin(wisudaRecords, eq(wisudaRecords.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .leftJoin(partners, eq(partners.id, latestMagang.partnerId))
    .$dynamic()
  return wisuda ? q.leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id)) : q
}

// Ids that match nothing (or fall outside `scope`) are skipped, like rows a filter no longer matches
export async function targets(target: BulkTarget, tx: DbOrTx, lock: boolean, scope?: SQL) {
  const where = and('ids' in target ? inArray(studentProfiles.id, target.ids) : studentWhere(target.filter), scope)
  const wisuda = 'filter' in target && !!target.filter.wisuda?.length
  const q = selectTargets(tx, wisuda).where(where).orderBy(asc(studentProfiles.id))
  if (!lock) return q
  const locked = await q.for('no key update', { of: studentProfiles })
  // The status is in status_periods, which a lock that waited doesn't read again: read the rows again now they are ours,
  // under the same filter, so one that stopped matching meanwhile is left out
  return locked.length ? selectTargets(tx, wisuda).where(and(inArray(studentProfiles.id, locked.map((r) => r.id)), where)).orderBy(asc(studentProfiles.id)) : []
}

export type Target = Awaited<ReturnType<typeof targets>>[number]

// Bulk Ubah status's words for each refusal (statusRefusal), read in a list of students; the form has its own (statusRefused)
const SKIP_WORDS: Record<StatusRefusal, (r: Target) => string> = {
  STATUS_LOCKED: (r) => r.status === 'naik_program'
    ? 'Sudah Naik program, jadi statusnya tidak diubah di sini. Ubah status di data programnya yang baru.'
    : `Sudah Lulus, jadi statusnya tidak diubah lewat Ubah status. Bila Lulus-nya keliru, pakai ${lulusUndoNameOf(r.lulusVia)} di halaman mahasiswa.`,
  SEDANG_MAGANG: () => 'Sedang magang. Catat Kembali dari tempat magang di bagian Magang, bukan lewat Ubah status.',
  ANOTHER_PROFILE_ACTIVE: () => 'Sudah punya data program lain yang In house, Magang atau Cuti. Ubah status data itu dulu.',
  BEFORE_MAGANG_START: (r) => beforePlaceStart({ name: r.placeName ?? '', startedOn: r.placeSince! }, 'sekarang').message,
  PERIOD_DATE: (r) => `Statusnya sekarang sejak ${formatTanggal(r.statusSince!)}. Pilih tanggal pada atau setelahnya.`,
}

/**
 * Who of `rows` the change to `body.status` reaches, and who is skipped and why: the one decision the preview and the
 * apply share, so the count before the action is its result. `studying` is the entry each student studies in now; the
 * rows are taken in turn against it, as a student studies one program at a time. A row already in the status is neither.
 */
function decide(rows: Target[], studying: Map<string, string>, body: z.infer<typeof BulkStatusPreviewBody>) {
  const since = body.since ?? witaDate(new Date())
  const studies = (CURRENT_STATUSES as readonly StudentStatus[]).includes(body.status)
  const holder = new Map(studying)
  const skipped: Skip[] = []
  const changing: Target[] = []
  for (const r of rows) {
    if (r.status === body.status) continue
    const held = holder.get(r.studentId)
    const refused = statusRefusal(r, body.status, since, !!held && held !== r.id)
    if (refused) {
      skipped.push({ id: r.id, nim: r.nim, name: r.name, reason: refused, message: SKIP_WORDS[refused](r) })
      continue
    }
    if (studies) holder.set(r.studentId, r.id)
    else if (holder.get(r.studentId) === r.id) holder.delete(r.studentId)
    changing.push(r)
  }
  return { since, changing, skipped }
}

// The entry each of these students studies in now (In house, Training or Cuti)
async function studyingOf(tx: DbOrTx, rows: Target[]): Promise<Map<string, string>> {
  if (!rows.length) return new Map()
  const current = await tx.select({ studentId: statusPeriods.studentId, profileId: statusPeriods.studentProfileId }).from(statusPeriods)
    .where(and(inArray(statusPeriods.studentId, rows.map((r) => r.studentId)), eq(statusPeriods.current, true), inArray(statusPeriods.status, [...CURRENT_STATUSES])))
  return new Map(current.map((p) => [p.studentId, p.profileId]))
}

/**
 * The rule that refuses the form's Ubah status of this one entry, read as bulk Ubah status reads it, with the row read; null
 * when none does. The caller holds the entry's lock.
 */
export async function statusRefusalOf(tx: DbOrTx, id: string, to: StudentStatus, on: string): Promise<{ rule: StatusRefusal; row: Target } | null> {
  const [row] = await targets({ ids: [id] }, tx, false)
  const held = (await studyingOf(tx, [row])).get(row.studentId)
  const rule = statusRefusal(row, to, on, !!held && held !== id)
  return rule && { rule, row }
}

// What applyBulkStatus would do with the same body: it refuses Training as a target, and skips the same students
export async function previewBulkStatus(body: z.infer<typeof BulkStatusPreviewBody>): Promise<z.infer<typeof BulkStatusPreview>> {
  if (body.status === 'training') throw useMulaiMagang()
  const rows = await targets(body.target, db, false)
  const { changing, skipped } = decide(rows, await studyingOf(db, rows), body)
  return {
    total: rows.length,
    byStatus: studentStatusEnum.enumValues
      .map((status) => ({ status, count: rows.filter((r) => r.status === status).length }))
      .filter((s) => s.count > 0),
    changing: changing.length,
    skipped,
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
    const reason = isAway(body.status) ? body.reason! : null
    // Every skip is decided before anything is written
    const { since, changing, skipped } = decide(rows, await studyingOf(tx, rows), body)
    // Out of Training to Cuti or Keluar: the step ends the magang as Berhenti on the status day
    if (body.status === 'in_house') await lockOpenKelas(tx, changing.map((r) => r.id))
    for (const r of changing) await addStep(tx, r.id, { status: body.status, startedOn: since, reason, actor })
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
