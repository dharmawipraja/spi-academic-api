import { and, count, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { IsoInstant } from '../../lib/openapi.ts'
import { pageSchema, sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { formatTanggal, witaDayStart, witaNextDayStart } from '../../lib/time.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { classMeetings, classOfferings, enrollments } from '../offerings/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { auditLogs } from './schema.ts'
import { wisudaRecordEntries } from './wisuda-records.ts'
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
  // The wisuda actions, named as the action, and their Urungkan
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

export const AuditLogPage = pageSchema(AuditLogEntry)
  .extend({
    // What the ids on this page stand for, by id: a mahasiswa ("Ayu (26FBS1001)"), also behind a wisuda record, a kelas
    // kuliah or a pertemuan. An id with no row left has no name
    names: z.record(z.string(), z.string()),
  })
  .openapi('AuditLogPage')

// The reader (Admin Sistem) sees every value a row holds, private data, payments and nilai included (owner, 2026-12-24,
// before that payments and nilai were hidden, SAK-95). Only a Google Drive file id is replaced, wherever it sits: files
// reach people through the app alone (owner, 2026-12-04), and the id says nothing about the change. No password is ever in a row
export const DRIVE_ID_TEXT = '(ID file Google Drive disembunyikan)'
function maskDriveIds(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(maskDriveIds)
  if (!v || typeof v !== 'object') return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /driveId$/i.test(k) && x !== null ? DRIVE_ID_TEXT : maskDriveIds(x)]))
}

const ENROLLMENT_KEYS = ['enrollmentId', 'fromEnrollmentId', 'toEnrollmentId']
const isUuid = (v: unknown): v is string => typeof v === 'string' && z.uuid().safeParse(v).success

/** The names behind the ids a page's rows are about, and behind the mahasiswa inside a nilai or absensi save */
async function namesOf(logs: { entityType: string | null; entityId: string | null; before: unknown; after: unknown }[]): Promise<Record<string, string>> {
  const ids = { enrollment: new Set<string>(), profile: new Set<string>(), offering: new Set<string>(), meeting: new Set<string>(), wisuda: new Set<string>() }
  const walk = (v: unknown): void => {
    if (!v || typeof v !== 'object') return
    for (const [k, x] of Object.entries(v)) {
      if (!isUuid(x)) walk(x)
      else if (ENROLLMENT_KEYS.includes(k)) ids.enrollment.add(x)
      else if (k === 'studentProfileId') ids.profile.add(x)
    }
  }
  const ABOUT: Record<string, Set<string>> = { student: ids.profile, class_offering: ids.offering, class_meeting: ids.meeting, wisuda_record: ids.wisuda }
  for (const l of logs) {
    walk(l.before)
    walk(l.after)
    if (l.entityType && Object.hasOwn(ABOUT, l.entityType) && isUuid(l.entityId)) ABOUT[l.entityType]!.add(l.entityId)
  }
  const wisuda = await wisudaRecordEntries({ recordIds: [...ids.wisuda] })
  for (const w of wisuda) ids.profile.add(w.profileId)
  const person = { name: users.name, nim: students.nim }
  const kelasKuliah = { code: courses.code, course: courses.name, kelas: cohorts.label }
  const [byEnrollment, byProfile, offerings, meetings] = await Promise.all([
    ids.enrollment.size ? db.select({ id: enrollments.id, ...person }).from(enrollments).innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
      .innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId)).where(inArray(enrollments.id, [...ids.enrollment])) : [],
    ids.profile.size ? db.select({ id: studentProfiles.id, ...person }).from(studentProfiles)
      .innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId)).where(inArray(studentProfiles.id, [...ids.profile])) : [],
    ids.offering.size ? db.select({ id: classOfferings.id, ...kelasKuliah }).from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId))
      .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).where(inArray(classOfferings.id, [...ids.offering])) : [],
    ids.meeting.size ? db.select({ id: classMeetings.id, date: classMeetings.date, ...kelasKuliah }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
      .innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).where(inArray(classMeetings.id, [...ids.meeting])) : [],
  ])
  const people = new Map([...byEnrollment, ...byProfile].map((r) => [r.id, `${r.name} (${r.nim})`]))
  return Object.fromEntries([
    ...people,
    ...wisuda.flatMap((w) => { const who = people.get(w.profileId); return who ? [[w.id, who]] : [] }),
    ...offerings.map((r) => [r.id, `${r.code} ${r.course} · ${r.kelas}`]),
    ...meetings.map((r) => [r.id, `${r.code} ${r.course} · ${r.kelas} · ${formatTanggal(r.date)}`]),
  ])
}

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
  const items: AuditLogEntry[] = rows.map(({ log, actorName }) => ({
    id: String(log.id),
    action: log.action,
    actor: log.actorId && actorName !== null ? { id: log.actorId, name: actorName } : null,
    entityType: log.entityType,
    entityId: log.entityId,
    before: maskDriveIds(log.before),
    after: maskDriveIds(log.after),
    ip: log.ip,
    createdAt: log.createdAt.toISOString(),
  }))
  return { items, page: q.page, pageSize: q.pageSize, total, names: await namesOf(rows.map((r) => r.log)) }
}
