import { and, count, desc, eq, gte, lt } from 'drizzle-orm'
import { IsoInstant } from '../../lib/openapi.ts'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { witaDayStart, witaNextDayStart } from '../../lib/time.ts'
import { users } from '../auth/schema.ts'
import { auditLogs } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

// Later phases add to this union
export type AuditAction =
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.password_changed'
  | 'auth.password_change_failed'
  | 'user.created'
  | 'user.updated'
  | 'user.roles_changed'
  | 'user.password_reset'
  | 'student.login_activated'
  | 'student.login_resent'
  | 'jurusan.created'
  | 'jurusan.updated'
  | 'jurusan.deleted'
  | 'term.created'
  | 'term.activated'
  | 'term.deactivated'
  | 'term.closed'
  | 'term.reopened'
  | 'term.dates_changed'
  | 'term.deleted'
  | 'course.created'
  | 'course.updated'
  | 'course.deleted'
  | 'course.imported'
  | 'curriculum_package.updated'
  | 'curriculum_package.imported'
  | 'cohort.created'
  | 'cohort.updated'
  | 'cohort.deleted'
  | 'cohort.imported'
  | 'student.created'
  | 'student.updated'
  | 'student.imported'
  | 'student.continued'
  | 'student.continue_cancelled'
  | 'student.period_fixed'
  | 'student.classes_added'
  | 'student.exported'
  | 'student.document_downloaded'
  | 'student.certificate_taken_back'
  | 'student.prior_grades_imported'
  | 'student.prior_grade_deleted'
  | 'employee.updated'
  | 'employee.courses_set'
  | 'employee.imported'
  | 'employee.exported'
  | 'class_offering.generated'
  | 'class_offering.lecturers_changed'
  | 'class_offering.lecturers_filled'
  | 'class_offering.schedule_changed'
  | 'class_offering.deleted'
  | 'class_offering.cancelled'
  | 'class_offering.restored'
  | 'class_offering.meetings_synced'
  | 'class_offering.exported'
  | 'cohort.absensi_exported'
  | 'class_offering.nilai_template_downloaded'
  | 'class_meeting.added'
  | 'class_meeting.changed'
  | 'class_meeting.cancelled'
  | 'class_meeting.restored'
  | 'class_meeting.reset'
  | 'class_meeting.deleted'
  | 'class_meeting.attendance_saved'
  | 'student.classes_followed'
  | 'room.created'
  | 'room.updated'
  | 'room.deleted'
  | 'settings.updated'
  | 'enrollment.created'
  | 'enrollment.deleted'
  | 'enrollment.nilai_saved'
  | 'graduation.round_created'
  | 'graduation.round_updated'
  | 'graduation.round_closed'
  | 'graduation.round_deleted'
  | 'graduation.attendance_recorded'
  | 'graduation.attendance_fixed'
  | 'student.lulus'
  | 'student.lulus_undone'
  | 'student.alumni_updated'
  | 'student.lunas_confirmed'
  | 'magang.started'
  | 'magang.returned'
  | 'magang.moved'
  | 'magang.supervisor_changed'
  | 'magang.undone'
  | 'magang.fixed'
  | 'magang.laporan_uploaded'
  | 'magang.laporan_undone'
  | 'magang.nilai_saved'
  | 'tugas_akhir.uploaded'
  | 'tugas_akhir.undone'
  | 'tugas_akhir.nilai_saved'
  | 'partner.created'
  | 'partner.updated'
  | 'partner.mou_uploaded'
  // The wisuda actions (spec 2026-11-18 §6.3), named as the action, and their Urungkan
  | 'graduation.tandai_bayar'
  | 'graduation.hapus_tanda_bayar'
  | 'graduation.tidak_ikut'
  | 'graduation.ikutkan_gelombang'
  | 'graduation.batal'
  | 'graduation.ikutkan_wisuda'
  | 'graduation.urungkan'
  | 'graduation.exported'

export type AuditEntry = {
  actorId: string | null
  action: AuditAction
  entityType?: string
  entityId?: string
  before?: unknown
  after?: unknown
  ip?: string | null
}

// Pass the caller's transaction so the audit row commits or rolls back with the change. Returns the row's id, which a
// wisuda action hands back for its Urungkan.
export async function recordAudit(entry: AuditEntry, tx: DbOrTx = db): Promise<number> {
  const row = firstRow(await tx.insert(auditLogs).values(entry).returning({ id: auditLogs.id }))
  return row.id
}

/** Many audit rows, a thousand per insert: a bulk change on a filter has no row cap, and one insert takes at most 65,535 parameters */
export async function recordAudits(entries: AuditEntry[], tx: DbOrTx = db): Promise<void> {
  for (let i = 0; i < entries.length; i += 1000) await tx.insert(auditLogs).values(entries.slice(i, i + 1000))
}

/** A download's or export's audit row: written once the file is built, so a failed build records nothing, and in a transaction as every audit row is */
export const recordDownload = (entry: AuditEntry): Promise<number> => db.transaction((tx) => recordAudit(entry, tx))

export const AuditLogEntry = z
  .object({
    id: z.string(),
    action: z.string(),
    actor: z.object({ id: z.string(), name: z.string() }).nullable(),
    entityType: z.string().nullable(),
    entityId: z.string().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    ip: z.string().nullable(),
    createdAt: IsoInstant,
  })
  .openapi('AuditLogEntry')
export type AuditLogEntry = z.infer<typeof AuditLogEntry>

/**
 * What the audit reader (Admin Sistem, who has no access to student or wisuda data) doesn't see of each entity type's
 * rows. It fails closed: a type missing here shows no before or after at all, so a new one is private until listed.
 *
 * Payment facts are hidden wherever hiding works (ruling R16): the wisuda fee tick, and the download filters that would tell
 * who owes today (payment, the wisuda word). Payment amounts are never shown to Admin Sistem, whichever row carries them:
 * no current write puts one in a student row, and the keys stay hidden so a future writer can't expose them. Whether biaya kuliah was lunas at a step is shown on the rows
 * of that step (the upload's outcome, a Lulus, Koreksi's Tidak ikut to Hadir): every Lulus means it was, and the order of
 * the rows tells it whatever field is dropped, so hiding one would only pretend. The reasons, the NIK, the phone, the birth place and date, the address, the kontak darurat and the
 * laporan and tugas akhir files are hidden too. So is every nilai (SAK-95): the magang and tugas akhir aspects, a nilai
 * sebelum sistem's score, the kelas kuliah sheet's rows and scores that followed a kelas move; the dosen, exam and role stay.
 */
const NILAI_KEYS = ['score', 'scoresMoved']
// The aspects, on Simpan nilai's own rows only: `format` is also a document download's file type
const ASPECT_KEYS = ['format', 'bimbingan', 'ketepatan', 'pendahuluan', 'teori', 'pembahasan', 'presentasi', 'materi']
const HIDDEN: Record<string, readonly string[]> = {
  student: ['totalFee', 'paidAmount', 'outstandingBalance', 'nik', 'phone', 'birthPlace', 'birthDate', 'address', 'emergencyName', 'emergencyRelation', 'emergencyPhone', 'statusReason', 'reason', 'laporanDriveId', 'laporanName', ...NILAI_KEYS],
  // The fee tick is a payment fact, and the reasons are private (reason: Koreksi kehadiran's); tidakIkutAuto marks a payment-caused Tidak ikut
  wisuda_record: ['feePaidAt', 'tidakIkutReason', 'tidakIkutAuto', 'batalReason', 'reason'],
  // A round row itself (name, deadline, ceremony) is not private; only a download's filter is, below
  graduation_round: [],
  settings: [],
  user: [], login: [], employee: [], jurusan: [], term: [], course: [], curriculum_package: [], cohort: [], enrollment: [],
  // Simpan nilai's rows hold each student's scores; a restore carries the scores that followed
  class_offering: ['rows', 'scoresMoved'],
  // A meeting's absensi per student is student data; its Materi note is not
  // The MoU's Drive file id: files reach people only through the app (owner, 2026-12-04)
  class_meeting: ['students'], partner: ['driveId'], room: [],
}
// Next to a search for one NIM, a payment or wisuda filter (Belum lunas, Belum bayar, Terdaftar) tells who owes today, and a
// nilai filter (Gagal) whose nilai failed (SAK-95). The `magang` filter stays visible: Laporan diterima is a laporan fact
const HIDDEN_FILTER: Record<string, readonly string[]> = { student: ['payment', 'wisuda', 'nilai'], graduation_round: ['word', 'search'] }

// Aksi is left out: its cell shows a label, so the stored action's order would read as random
export const AUDIT_SORTS = ['createdAt', 'actor', 'entity'] as const
const SORT_COLUMNS = { createdAt: auditLogs.createdAt, actor: users.name, entity: [auditLogs.entityType, auditLogs.entityId] }

export async function listAuditLogs(q: {
  action?: string
  actorId?: string
  entityType?: string
  entityId?: string
  from?: string
  to?: string
  page: number
  pageSize: number
  sort?: (typeof AUDIT_SORTS)[number]
  dir?: 'asc' | 'desc'
}) {
  const where = and(
    q.action ? eq(auditLogs.action, q.action) : undefined,
    q.actorId ? eq(auditLogs.actorId, q.actorId) : undefined,
    q.entityType ? eq(auditLogs.entityType, q.entityType) : undefined,
    q.entityId ? eq(auditLogs.entityId, q.entityId) : undefined,
    q.from ? gte(auditLogs.createdAt, witaDayStart(q.from)) : undefined,
    q.to ? lt(auditLogs.createdAt, witaNextDayStart(q.to)) : undefined,
  )
  const { total } = firstRow(await db.select({ total: count() }).from(auditLogs).where(where))
  const rows = await db
    .select({ log: auditLogs, actorName: users.name })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(where)
    .orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
  // The stored rows keep everything; the listing leaves out what HIDDEN names
  const hideBalance = (log: { entityType: string | null; action: string }, v: unknown) => {
    const byType = log.entityType && Object.hasOwn(HIDDEN, log.entityType) ? HIDDEN[log.entityType] : undefined
    if (!byType) return null
    // The tugas akhir file (tugas_akhir.uploaded and undone), whose name holds the student's; a rename (student.updated) keeps its name
    const hidden = [...byType, ...(log.action.startsWith('tugas_akhir.') ? ['driveId', 'name'] : []), ...(log.action.endsWith('.nilai_saved') ? ASPECT_KEYS : [])]
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    const rest: Record<string, unknown> = Object.fromEntries(Object.entries(v).filter(([k]) => !hidden.includes(k)))
    // A download's filter can read "belum lunas" (or "belum bayar" on the Wisuda page) next to one NIM and a count of 1,
    // which is a payment fact about that student
    if (rest.filter && typeof rest.filter === 'object') {
      const drop = HIDDEN_FILTER[log.entityType ?? ''] ?? []
      rest.filter = Object.fromEntries(Object.entries(rest.filter).filter(([k]) => !drop.includes(k)))
    }
    return rest
  }
  const items: AuditLogEntry[] = rows.map(({ log, actorName }) => ({
    id: String(log.id),
    action: log.action,
    actor: log.actorId && actorName !== null ? { id: log.actorId, name: actorName } : null,
    entityType: log.entityType,
    entityId: log.entityId,
    before: hideBalance(log, log.before),
    after: hideBalance(log, log.after),
    ip: log.ip,
    createdAt: log.createdAt.toISOString(),
  }))
  return { items, page: q.page, pageSize: q.pageSize, total }
}
