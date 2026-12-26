import { z } from '@hono/zod-openapi'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor, SessionUser } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { continuedSpansSql } from '../students/classes.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { termStarted, terms } from '../terms/schema.ts'
import { WeekMeeting, listedOn, lockOpenClass, meetingHappened, meetingWithOffering } from './meetings.ts'
import { attendanceStatusEnum, classMeetings, classOfferings, enrollments, meetingAttendance, meetingLecturers } from './schema.ts'
import type { AttendanceStatus } from './schema.ts'
import { READ_ONLY_REASON } from './service.ts'

// Absensi is only a record. Nothing is calculated from it or enforced.

export const AttendanceStatusSchema = z.enum(attendanceStatusEnum.enumValues)
const AttendanceRow = z.object({ studentProfileId: z.string(), nim: z.string(), name: z.string(), status: AttendanceStatusSchema.nullable() })
export const AttendanceView = z.object({
  meeting: WeekMeeting.extend({ materi: z.string().nullable(), metode: z.string().nullable(), catatan: z.string().nullable() }),
  // Fillable now; when not, readOnlyReason says why (closed semester, cancelled, not held yet)
  editable: z.boolean(),
  readOnlyReason: z.string().nullable(),
  students: z.array(AttendanceRow),
}).openapi('AttendanceView')
export type AttendanceView = z.infer<typeof AttendanceView>
// What is written with the statuses, by its label; Catatan is the optional one
const NOTES = { materi: 'Materi Pokok', metode: 'Metode Pembelajaran', catatan: 'Catatan' } as const
type Note = keyof typeof NOTES
const NOTE_KEYS = Object.keys(NOTES) as Note[]
type AttendanceInput = Partial<Record<Note, string | null>> & { statuses: { studentProfileId: string; status: AttendanceStatus | null }[] }

const meetingNotFound = () => new AppError(404, 'MEETING_NOT_FOUND', 'Pertemuan tidak ditemukan')
const isStaff = (viewer: SessionUser) => viewer.roles.includes('staf_akademik')

type MeetingFacts = Record<Note, string | null> & { id: string; offeringId: string; date: string; cancelledReason: string | null; termStartsOn: string | null; termClosed: boolean; termStarted: boolean; offeringCancelled: boolean }

async function factsOf(tx: DbOrTx, meetingId: string): Promise<MeetingFacts | undefined> {
  const [r] = await tx.select({
    id: classMeetings.id, offeringId: classMeetings.offeringId, date: classMeetings.date, cancelledReason: classMeetings.cancelledReason, materi: classMeetings.materi, metode: classMeetings.metode, catatan: classMeetings.catatan,
    termStartsOn: terms.startsOn, closedAt: terms.closedAt, startedAt: terms.startedAt, isActive: terms.isActive, offeringCancelledAt: classOfferings.cancelledAt,
  }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId)).innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(eq(classMeetings.id, meetingId))
  return r && { ...r, termClosed: r.closedAt !== null, termStarted: termStarted(r), offeringCancelled: r.offeringCancelledAt !== null }
}

// Who fills a meeting's absensi: Staf Akademik any; a dosen one they are a dosen of (the mata kuliah's, or as dosen pengganti)
async function canFill(tx: DbOrTx, meetingId: string, viewer: SessionUser): Promise<boolean> {
  if (isStaff(viewer)) return true
  const mine = await tx.select({ id: meetingLecturers.userId }).from(meetingLecturers).where(and(eq(meetingLecturers.meetingId, meetingId), eq(meetingLecturers.userId, viewer.id)))
  return mine.length > 0
}
async function assertCanSee(tx: DbOrTx, meetingId: string, viewer: SessionUser): Promise<void> {
  if (!(await canFill(tx, meetingId, viewer))) throw meetingNotFound()
}

// As nilai: nothing is written in a semester before Mulai, whose date guards (Ubah tanggal, TERM_STARTED) assume so
const NOT_STARTED = 'Semester ini belum dimulai, jadi absensinya belum bisa diisi.'

// Why a meeting can't be filled now, in the order the checks run; null when it can
function readOnlyReason(f: MeetingFacts, today: string): string | null {
  if (f.termClosed) return 'Semester ini sudah lewat, jadi absensinya tidak bisa diubah lagi.'
  if (!f.termStarted) return NOT_STARTED
  if (f.offeringCancelled) return 'Kelas kuliah ini dibatalkan. Pulihkan dulu bila ingin mengisi absensinya.'
  if (f.cancelledReason !== null) return 'Pertemuan ini dibatalkan, jadi tidak ada absensinya.'
  if (f.date > today) return 'Absensi diisi mulai tanggal pertemuannya.'
  return null
}

/** The order of a class's students on every page and in every Excel file: by NIM, like its Mahasiswa list (owner, 2026-12-24) */
export const byNim = (a: { nim: string }, b: { nim: string }) => a.nim.localeCompare(b.nim)

/**
 * Who is on a meeting's list: the mata kuliah's students on that date (listedOn), plus anyone already given a status
 * there. A rejoin reuses the class row, so the meetings between leaving and coming back list the student too, which
 * is accepted.
 */
async function attendanceRoster(tx: DbOrTx, f: Pick<MeetingFacts, 'id' | 'offeringId' | 'date' | 'termStartsOn'>) {
  const [rows, marks] = await Promise.all([
    tx.select({ studentProfileId: enrollments.studentProfileId, source: enrollments.source, createdAt: enrollments.createdAt, leftAt: enrollments.leftAt, continuedSpans: continuedSpansSql, nim: students.nim, name: users.name })
      .from(enrollments).innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
      .where(eq(enrollments.offeringId, f.offeringId)),
    // With their names: a student given a status stays listed even if their class row is gone (a later term's rows are deleted)
    tx.select({ studentProfileId: meetingAttendance.studentProfileId, status: meetingAttendance.status, nim: students.nim, name: users.name })
      .from(meetingAttendance).innerJoin(studentProfiles, eq(studentProfiles.id, meetingAttendance.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
      .where(eq(meetingAttendance.meetingId, f.id)),
  ])
  const statusOf = new Map(marks.map((m) => [m.studentProfileId, m.status]))
  const listed = new Map(rows.filter((r) => listedOn(r, f.date, f.termStartsOn)).map((r) => [r.studentProfileId, { studentProfileId: r.studentProfileId, nim: r.nim, name: r.name }]))
  for (const m of marks) listed.set(m.studentProfileId, { studentProfileId: m.studentProfileId, nim: m.nim, name: m.name })
  return [...listed.values()]
    .map((r) => ({ ...r, status: statusOf.get(r.studentProfileId) ?? null }))
    .sort(byNim)
}

async function viewOf(tx: DbOrTx, meetingId: string, today: string): Promise<AttendanceView> {
  const f = (await factsOf(tx, meetingId))!
  const meeting = (await meetingWithOffering(tx, meetingId))!
  const reason = readOnlyReason(f, today)
  return { meeting: { ...meeting, materi: f.materi, metode: f.metode, catatan: f.catatan }, editable: reason === null, readOnlyReason: reason, students: await attendanceRoster(tx, f) }
}

// Pimpinan reads any meeting's absensi, read-only (owner, 2026-11-30); a write still needs canFill
export async function getAttendance(meetingId: string, viewer: SessionUser): Promise<AttendanceView> {
  if (!(await factsOf(db, meetingId))) throw meetingNotFound()
  const fills = await canFill(db, meetingId, viewer)
  if (!fills && !viewer.roles.includes('pimpinan')) throw meetingNotFound()
  const view = await viewOf(db, meetingId, witaDate(new Date()))
  return fills ? view : { ...view, editable: false, readOnlyReason: READ_ONLY_REASON }
}

/**
 * Save a meeting's absensi: the statuses sent (null empties a row; students not sent keep theirs), Materi Pokok, Metode
 * Pembelajaran and Catatan. The first two are required (owner, 2026-12-26): what the save leaves holds both, or nothing at
 * all, so absensi filled on the wrong meeting can still be emptied (Hapus and Batalkan ask for that).
 * Locks the mata kuliah row, as every class write does, then the meeting.
 */
export async function saveAttendance(meetingId: string, input: AttendanceInput, viewer: SessionUser, actor: Actor): Promise<AttendanceView> {
  return db.transaction(async (tx) => {
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [found] = await tx.select({ offeringId: classMeetings.offeringId }).from(classMeetings).where(eq(classMeetings.id, meetingId))
    if (!found) throw meetingNotFound()
    await assertCanSee(tx, meetingId, viewer)
    await lockOpenClass(tx, found.offeringId)
    await tx.select({ id: classMeetings.id }).from(classMeetings).where(eq(classMeetings.id, meetingId)).for('update')
    const f = (await factsOf(tx, meetingId))!
    const today = witaDate(new Date())
    if (!f.termStarted) throw new AppError(409, 'TERM_NOT_STARTED', NOT_STARTED)
    if (f.cancelledReason !== null) throw new AppError(409, 'MEETING_CANCELLED', 'Pertemuan ini dibatalkan, jadi tidak ada absensinya.')
    if (f.date > today) throw new AppError(409, 'MEETING_NOT_HELD', 'Absensi diisi mulai tanggal pertemuannya.')

    const roster = await attendanceRoster(tx, f)
    const before = new Map(roster.map((r) => [r.studentProfileId, r.status]))
    if (input.statuses.some((s) => !before.has(s.studentProfileId))) {
      throw new AppError(400, 'NOT_ON_LIST', 'Ada mahasiswa yang tidak terdaftar di pertemuan ini. Muat ulang halaman.')
    }
    // Only when sent: a save of statuses alone leaves what someone else may have just written
    const noteOf = (n: Note) => (input[n] === undefined ? f[n] : input[n]?.trim() || null)
    const notes = { materi: noteOf('materi'), metode: noteOf('metode'), catatan: noteOf('catatan') }
    const statuses = new Map([...before, ...input.statuses.map((s) => [s.studentProfileId, s.status] as const)])
    const missing = (['materi', 'metode'] as const).filter((n) => !notes[n])
    if (missing.length && (NOTE_KEYS.some((n) => notes[n]) || [...statuses.values()].some((s) => s !== null))) {
      // The page asks for both itself, so this is read mostly on one opened before it had them
      throw new AppError(400, 'MATERI_METODE_REQUIRED', `Isi ${missing.map((n) => NOTES[n]).join(' dan ')} dulu. Kalau kolomnya tidak ada, muat ulang halaman.`)
    }

    const changed: { studentProfileId: string; before: AttendanceStatus | null; after: AttendanceStatus | null }[] = []
    for (const s of new Map(input.statuses.map((x) => [x.studentProfileId, x.status]))) {
      const [studentProfileId, after] = s
      const was = before.get(studentProfileId) ?? null
      if (was === after) continue
      if (after === null) {
        await tx.delete(meetingAttendance).where(and(eq(meetingAttendance.meetingId, meetingId), eq(meetingAttendance.studentProfileId, studentProfileId)))
      } else {
        await tx.insert(meetingAttendance).values({ meetingId, studentProfileId, status: after, updatedBy: actor.id })
          .onConflictDoUpdate({ target: [meetingAttendance.meetingId, meetingAttendance.studentProfileId], set: { status: after, updatedBy: actor.id, updatedAt: new Date() } })
      }
      changed.push({ studentProfileId, before: was, after })
    }
    const changedNotes = NOTE_KEYS.filter((n) => notes[n] !== f[n])
    if (changedNotes.length) await tx.update(classMeetings).set({ ...notes, updatedAt: new Date() }).where(eq(classMeetings.id, meetingId))
    if (changed.length || changedNotes.length) {
      await recordAudit({
        actorId: actor.id, action: 'class_meeting.attendance_saved', entityType: 'class_meeting', entityId: meetingId,
        after: {
          ...(changed.length ? { students: changed } : {}),
          ...Object.fromEntries(changedNotes.map((n) => [n, { before: f[n], after: notes[n] }])),
        },
        ip: actor.ip,
      }, tx)
    }
    return viewOf(tx, meetingId, today)
  })
}

export const AttendanceSummaryRow = z.object({
  studentProfileId: z.string(), nim: z.string(), name: z.string(),
  hadir: z.number().int(), izin: z.number().int(), sakit: z.number().int(), alpa: z.number().int(),
  // Held meetings the student is listed on with no status yet
  empty: z.number().int(),
}).openapi('AttendanceSummaryRow')
export type AttendanceSummaryRow = z.infer<typeof AttendanceSummaryRow>

// A student's statuses summed: over one class's meetings (Absensi saya), or over a kelas's classes (Rekap absensi kelas)
export const AttendanceCounts = z.object({ hadir: z.number().int(), izin: z.number().int(), sakit: z.number().int(), alpa: z.number().int(), empty: z.number().int() })
export type AttendanceCounts = z.infer<typeof AttendanceCounts>
export const NO_ATTENDANCE: AttendanceCounts = { hadir: 0, izin: 0, sakit: 0, alpa: 0, empty: 0 }
/** The two summed; a null (a class the student was never on) adds nothing */
export const addCounts = (t: AttendanceCounts, c: AttendanceCounts | null): AttendanceCounts =>
  c ? { hadir: t.hadir + c.hadir, izin: t.izin + c.izin, sakit: t.sakit + c.sakit, alpa: t.alpa + c.alpa, empty: t.empty + c.empty } : t

/** Rekap absensi: each student's statuses over the mata kuliah's held, not cancelled meetings so far. */
export async function attendanceSummary(offeringId: string): Promise<AttendanceSummaryRow[]> {
  return summaryOf(await attendanceSummaries([offeringId]), offeringId)
}

/** One class's rows out of attendanceSummaries; a class that wasn't there is not found, as attendanceSummary answers */
export function summaryOf(summaries: Map<string, AttendanceSummaryRow[]>, offeringId: string): AttendanceSummaryRow[] {
  const found = summaries.get(offeringId)
  if (!found) throw new AppError(404, 'CLASS_OFFERING_NOT_FOUND', 'Kelas kuliah tidak ditemukan')
  return found
}

/**
 * attendanceSummary of many classes at once, by class id, in four queries however many there are (a kelas's Rekap
 * absensi, Absensi saya); a class that doesn't exist has no entry.
 */
export async function attendanceSummaries(offeringIds: string[]): Promise<Map<string, AttendanceSummaryRow[]>> {
  const out = new Map<string, AttendanceSummaryRow[]>()
  if (!offeringIds.length) return out
  const offerings = await db.select({ id: classOfferings.id, termStartsOn: terms.startsOn, closedAt: terms.closedAt }).from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).where(inArray(classOfferings.id, offeringIds))
  if (!offerings.length) return out
  const ids = offerings.map((o) => o.id)
  const [allMeetings, allRows, allMarks] = await Promise.all([
    db.select({ offeringId: classMeetings.offeringId, id: classMeetings.id, date: classMeetings.date, startsAt: classMeetings.startsAt, cancelledReason: classMeetings.cancelledReason }).from(classMeetings).where(inArray(classMeetings.offeringId, ids)),
    db.select({ offeringId: enrollments.offeringId, studentProfileId: enrollments.studentProfileId, source: enrollments.source, createdAt: enrollments.createdAt, leftAt: enrollments.leftAt, continuedSpans: continuedSpansSql, nim: students.nim, name: users.name })
      .from(enrollments).innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
      .where(inArray(enrollments.offeringId, ids)),
    db.select({ offeringId: classMeetings.offeringId, meetingId: meetingAttendance.meetingId, studentProfileId: meetingAttendance.studentProfileId, status: meetingAttendance.status, nim: students.nim, name: users.name })
      .from(meetingAttendance).innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId))
      .innerJoin(studentProfiles, eq(studentProfiles.id, meetingAttendance.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
      .where(inArray(classMeetings.offeringId, ids)),
  ])
  for (const o of offerings) {
    const meetings = allMeetings.filter((m) => m.offeringId === o.id)
    const rows = allRows.filter((r) => r.offeringId === o.id)
    const marks = allMarks.filter((k) => k.offeringId === o.id)
    const withAbsensi = new Set(marks.map((k) => k.meetingId))
    const held = meetings.filter((m) => m.cancelledReason === null && meetingHappened(m, withAbsensi.has(m.id), o.closedAt))
    const heldIds = new Set(held.map((m) => m.id))
    // A student with absensi but no class row any more (a later term's rows are deleted) still has a line
    const gone = [...new Map(marks.filter((k) => !rows.some((r) => r.studentProfileId === k.studentProfileId)).map((k) => [k.studentProfileId, k])).values()]
      .map((k) => ({ studentProfileId: k.studentProfileId, source: 'manual' as const, createdAt: new Date(8.64e15), leftAt: null, nim: k.nim, name: k.name }))
    out.set(o.id, [...rows, ...gone].sort(byNim).map((r) => {
      const mine = marks.filter((k) => k.studentProfileId === r.studentProfileId && heldIds.has(k.meetingId))
      const count = (s: AttendanceStatus) => mine.filter((k) => k.status === s).length
      const empty = held.filter((m) => listedOn(r, m.date, o.termStartsOn) && !mine.some((k) => k.meetingId === m.id)).length
      return { studentProfileId: r.studentProfileId, nim: r.nim, name: r.name, hadir: count('hadir'), izin: count('izin'), sakit: count('sakit'), alpa: count('alpa'), empty }
    }))
  }
  return out
}
