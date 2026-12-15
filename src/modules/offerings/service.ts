import { and, asc, count, desc, eq, exists, ilike, inArray, isNotNull, isNull, ne, notExists, notInArray, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { sortedFirst } from '../../lib/pagination.ts'
import { employeeCourses } from '../employees/schema.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { LEVELS } from '../../types.ts'
import type { Actor, SessionUser } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang } from '../magang/schema.ts'
import { cohortMemberships, currentPeriods, statusPeriods, studentProfiles, studentStatusEnum, students } from '../students/schema.ts'
import { currentPeriod } from '../students/periods.ts'
import { notInHouseMessage } from '../students/service.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertTermOpen, termRank, termView } from '../terms/service.ts'
import { terms } from '../terms/schema.ts'
import { rooms } from '../rooms/schema.ts'
import { roomInactive } from '../rooms/service.ts'
import { continuedAsSql, copyScores, courseFitsChain, earlierEntries, heldRow, lastLeftScored, laterStatusSql, joinClasses } from '../students/classes.ts'
import type { ScoreMove } from '../students/classes.ts'
import { classOfferings, enrollments, offeringLecturers, offeringSlots } from './schema.ts'
import { HHMM, assertActiveLecturers, classCancelled, dropInactiveMeetingLecturers, listMeetings, offeringNotFound, syncMeetings } from './meetings.ts'
import type { Meeting } from './meetings.ts'
import { lockedByLulus } from './nilai.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { finalScoreSql } from './nilai-math.ts'
import { firstRow } from '../../lib/rows.ts'

// Only In house students sit in classes; Training (magang) students don't (the owner, 2026-11-20)
export const STUDYING_STATUSES: StudentStatus[] = ['in_house']

export const CohortRef = z.object({ id: z.string(), name: z.string() })

export const termNotFound = () => new AppError(404, 'TERM_NOT_FOUND', 'Semester tidak ditemukan')

// One weekly row as the views show it: the room by name (and id, once picked from the room list)
export const ScheduleSlot = z.object({
  day: z.number().int().min(1).max(7),
  startsAt: z.string().regex(HHMM),
  endsAt: z.string().regex(HHMM),
  room: z.string().nullable(),
  roomId: z.string().nullable(),
}).openapi('ScheduleSlot')

// One weekly row as staff set it: the room is picked from the fixed list (the owner, 2026-11-20), or left empty
const SlotInput = z.object({
  day: z.number().int().min(1).max(7),
  startsAt: z.string().regex(HHMM),
  endsAt: z.string().regex(HHMM),
  roomId: z.uuid().nullable(),
}).refine((s) => s.endsAt > s.startsAt, { message: 'Jam selesai harus setelah jam mulai', path: ['endsAt'] }).openapi('SlotInput')
type SlotInput = z.infer<typeof SlotInput>

// A class's week: within the campus day, and no two rows of one class at overlapping times on the same day. Clashes with
// other classes only warn (the owner, 2026-11-20), so they are the web's to show.
// A row as the editor last saw it (`before` on PUT .../slots): checked only against the class's rows, so not against
// today's rules, which an older row may not meet; the room's name the views carry is ignored
export const SlotKey = z.object({ day: z.number().int(), startsAt: z.string().max(8), endsAt: z.string().max(8), roomId: z.string().max(64).nullable() }).openapi('SlotKey')
export type SlotKey = z.infer<typeof SlotKey>

export const ClassWeek = z.array(SlotInput).max(14)
  .refine((rows) => rows.every((r) => r.startsAt >= '06:00' && r.endsAt <= '22:00'), { message: 'Jadwal harus di antara jam 06.00 dan 22.00' })
  // Pairwise, so only on a list within the cap (zod runs refinements even after .max fails)
  .refine((rows) => rows.length > 14 || !rows.some((a, i) => rows.some((b, j) => j > i && a.day === b.day && a.startsAt < b.endsAt && b.startsAt < a.endsAt)), { message: 'Dua jadwal kelas kuliah ini bertumpuk pada hari yang sama' })
export type ScheduleSlot = z.infer<typeof ScheduleSlot>

export const ClassOffering = z.object({
  id: z.string(),
  term: z.object({ id: z.string(), name: z.string() }),
  semester: z.number().int(),
  cohort: CohortRef,
  course: z.object({ id: z.string(), code: z.string(), name: z.string(), sks: z.number().int() }),
  lecturers: z.array(z.object({ id: z.string(), name: z.string() })),
  slots: z.array(ScheduleSlot),
  // Students still in the class; one who left In house this term stays on its list, marked, but isn't counted
  studentCount: z.number().int(),
  // Those who left In house this term (magang, Cuti, Keluar): still on the list, marked, apart from studentCount
  leftCount: z.number().int(),
  // Nilai progress over the class's sheet rows (those in the class or left In house mid-term): complete = every weighted component entered
  nilaiComplete: z.number().int(),
  nilaiTotal: z.number().int(),
  cancelled: z.boolean(),
  // The term is over: nothing about the class can change
  termClosed: z.boolean(),
}).openapi('ClassOffering')
export type ClassOffering = z.infer<typeof ClassOffering>

export const ClassOfferingDetail = ClassOffering.extend({
  students: z.array(z.object({
    enrollmentId: z.string(),
    studentProfileId: z.string(),
    nim: z.string(),
    name: z.string(),
    cohortName: z.string().nullable(),
    status: z.enum(studentStatusEnum.enumValues),
    // Left In house during this term (magang, Cuti, Keluar): kept on the list, marked, with `status` saying why
    left: z.boolean(),
    // A left row a later program of the student now counts for, still sitting in the class: that program's level ("lanjut ke D2")
    continuedAs: z.enum(LEVELS).nullable(),
    // On a left row of an earlier program: the current status of the student's newest program (students/classes.ts
    // laterStatusSql), so a continued seat whose later program went on Cuti shows Cuti; null otherwise
    laterStatus: z.enum(studentStatusEnum.enumValues).nullable(),
  })),
}).openapi('ClassOfferingDetail')
export type ClassOfferingDetail = z.infer<typeof ClassOfferingDetail>

// teaches: the mata kuliah asked for (courseId) is on this dosen's list
export const LecturerOption = z.object({ id: z.string(), name: z.string(), email: z.string().nullable(), supervising: z.number().int(), active: z.boolean(), teaches: z.boolean() }).openapi('LecturerOption')

const hhmm = (t: string) => t.slice(0, 5)

type Db = Pick<typeof db, 'select'>

// Views for the offerings matching `where`, in kelas name then course code order; lecturers, slots and counts are one query each
// `first`: order terms that go before the usual order (a sorted column on the Kelas Kuliah list)
export async function offeringViews(tx: Db, where: ReturnType<typeof and>, page?: { limit: number; offset: number }, first: SQL[] = []): Promise<ClassOffering[]> {
  const query = tx
    .select({
      id: classOfferings.id, semester: classOfferings.semester, term: terms, cancelledAt: classOfferings.cancelledAt,
      cohortId: cohorts.id, jurusanCode: jurusan.code, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label,
      // The SKS the class was made with (filled by a trigger), so a later edit of the course leaves it
      courseId: courses.id, code: courses.code, courseName: courses.name, sks: sql<number>`coalesce(${classOfferings.sks}, ${courses.sks})`.mapWith(Number),
    })
    .from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .where(where)
    .orderBy(...first, asc(jurusan.code), desc(cohorts.intakeYear), asc(cohorts.intakeWave), asc(cohorts.label), asc(courses.code), asc(classOfferings.id))
  const rows = await (page ? query.limit(page.limit).offset(page.offset) : query)
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const [lecturers, slots, counts, left, nilai] = await Promise.all([
    tx.select({ offeringId: offeringLecturers.offeringId, id: users.id, name: users.name }).from(offeringLecturers).innerJoin(users, eq(users.id, offeringLecturers.userId)).where(inArray(offeringLecturers.offeringId, ids)).orderBy(asc(users.name), asc(users.id)),
    tx.select().from(offeringSlots).where(inArray(offeringSlots.offeringId, ids)).orderBy(asc(offeringSlots.day), asc(offeringSlots.startsAt), asc(offeringSlots.id)),
    // Rows still in the class: the count stays right for a past term after its students moved on
    // A row that now counts for the student's later program (continuedAsSql) is still their seat, not one who left
    tx.select({ offeringId: enrollments.offeringId, n: count() }).from(enrollments)
      .where(and(inArray(enrollments.offeringId, ids), or(isNull(enrollments.leftAt), isNotNull(continuedAsSql)))).groupBy(enrollments.offeringId),
    tx.select({ offeringId: enrollments.offeringId, n: count() }).from(enrollments)
      .where(and(inArray(enrollments.offeringId, ids), eq(enrollments.leftReason, 'status'), isNull(continuedAsSql))).groupBy(enrollments.offeringId),
    tx.select({ offeringId: enrollments.offeringId, total: count(), complete: count(finalScoreSql) }).from(enrollments)
      .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
      .where(and(inArray(enrollments.offeringId, ids), heldRow)).groupBy(enrollments.offeringId),
  ])
  return rows.map((r) => ({
    id: r.id,
    term: { id: r.term.id, name: termView(r.term).name },
    semester: r.semester,
    cohort: { id: r.cohortId, name: r.label },
    course: { id: r.courseId, code: r.code, name: r.courseName, sks: r.sks },
    lecturers: lecturers.filter((l) => l.offeringId === r.id).map((l) => ({ id: l.id, name: l.name })),
    slots: slots.filter((x) => x.offeringId === r.id).map((x) => ({ day: x.day, startsAt: hhmm(x.startsAt), endsAt: hhmm(x.endsAt), room: x.room, roomId: x.roomId })),
    studentCount: counts.find((c) => c.offeringId === r.id)?.n ?? 0,
    leftCount: left.find((c) => c.offeringId === r.id)?.n ?? 0,
    nilaiComplete: nilai.find((c) => c.offeringId === r.id)?.complete ?? 0,
    nilaiTotal: nilai.find((c) => c.offeringId === r.id)?.total ?? 0,
    cancelled: r.cancelledAt !== null,
    termClosed: r.term.closedAt !== null,
  }))
}

const loadOffering = async (tx: Db, id: string) => (await offeringViews(tx, eq(classOfferings.id, id)))[0]

export const OFFERING_SORTS = ['course', 'kelas', 'studentCount', 'nilai'] as const
// Nilai progress as nilaiComplete and nilaiTotal count it, and as closePreview warns: held rows with and without a final
const heldRows = sql`from ${enrollments} where ${enrollments.offeringId} = ${classOfferings.id} and (${enrollments.leftReason} is null or ${enrollments.leftReason} = 'status')`
const missingNilai = sql`(select count(*) ${heldRows} and ${finalScoreSql} is null)`
const SORT_COLUMNS = {
  course: [courses.code, courses.name], kelas: cohorts.label,
  // As offeringViews counts studentCount: rows still in the class
  studentCount: sql`(select count(*) from ${enrollments} where ${enrollments.offeringId} = ${classOfferings.id} and (${enrollments.leftAt} is null or ${continuedAsSql} is not null))`,
  // The share with a final (a class with no rows has nothing missing), then the most missing first (SAK-14)
  nilai: [sql`coalesce((select count(${finalScoreSql}) ${heldRows})::numeric / nullif((select count(*) ${heldRows}), 0), 1)`, sql`-${missingNilai}`],
}

// incomplete: only the classes Tutup semester warns about (closePreview): not cancelled, a held row without a final
export type OfferingFilter = { termId: string; cohortId?: string; incomplete?: boolean; sort?: (typeof OFFERING_SORTS)[number]; dir?: 'asc' | 'desc' }
const offeringWhere = (q: OfferingFilter) => and(eq(classOfferings.termId, q.termId), q.cohortId ? eq(classOfferings.cohortId, q.cohortId) : undefined,
  q.incomplete ? and(isNull(classOfferings.cancelledAt), sql`${missingNilai} > 0`) : undefined)

export async function listOfferings(q: OfferingFilter & { page: number; pageSize: number }) {
  const where = offeringWhere(q)
  const { total } = firstRow(await db.select({ total: count() }).from(classOfferings).where(where))
  const items = await offeringViews(db, where, { limit: q.pageSize, offset: (q.page - 1) * q.pageSize }, sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir))
  return { items, page: q.page, pageSize: q.pageSize, total }
}

/** Every class the Kelas kuliah list shows for this filter, in its order, unpaged (the Excel download) */
export async function allOfferings(q: OfferingFilter): Promise<ClassOffering[]> {
  return offeringViews(db, offeringWhere(q), undefined, sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir))
}

async function loadDetail(tx: Db, id: string): Promise<ClassOfferingDetail | undefined> {
  const offering = await loadOffering(tx, id)
  if (!offering) return undefined
  const enrolled = await tx
    .select({ enrollmentId: enrollments.id, studentProfileId: studentProfiles.id, nim: students.nim, name: users.name, status: currentPeriods.status, left: enrollments.leftReason, continuedAs: continuedAsSql, laterStatus: laterStatusSql, label: cohorts.label })
    .from(enrollments)
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .leftJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt)))
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .where(and(eq(enrollments.offeringId, id), heldRow))
    .orderBy(asc(students.nim))
  return {
    ...offering,
    students: enrolled.map((s) => ({
      enrollmentId: s.enrollmentId, studentProfileId: s.studentProfileId, nim: s.nim, name: s.name, status: s.status, left: s.left === 'status', continuedAs: s.continuedAs, laterStatus: s.laterStatus,
      cohortName: s.label,
    })),
  }
}

// Who writes a class: Staf Akademik, or a dosen who teaches it
export async function teaches(tx: DbOrTx, offeringId: string, viewer: SessionUser): Promise<boolean> {
  if (viewer.roles.includes('staf_akademik')) return true
  const mine = await tx.select({ id: offeringLecturers.userId }).from(offeringLecturers).where(and(eq(offeringLecturers.offeringId, offeringId), eq(offeringLecturers.userId, viewer.id)))
  return mine.length > 0
}

// Staf Akademik pass; a dosen must teach the class. Not theirs looks the same as missing, so existence isn't leaked
export async function assertTeaches(tx: DbOrTx, offeringId: string, viewer: SessionUser): Promise<void> {
  if (!(await teaches(tx, offeringId, viewer))) throw offeringNotFound()
}

// Reading a class: Pimpinan reads every one (owner, 2026-11-30), everyone else as they write. Writes keep assertTeaches,
// so a Pimpinan who is also a dosen still writes only to their own classes.
export async function assertCanRead(tx: DbOrTx, offeringId: string, viewer: SessionUser): Promise<void> {
  if (viewer.roles.includes('pimpinan')) return
  await assertTeaches(tx, offeringId, viewer)
}
export const READ_ONLY_REASON = 'Hanya lihat. Diisi oleh dosen kelas kuliah ini atau Staf Akademik.'

export async function getOffering(id: string, viewer: SessionUser): Promise<ClassOfferingDetail> {
  const detail = await loadDetail(db, id)
  if (!detail) throw offeringNotFound()
  await assertCanRead(db, id, viewer)
  return detail
}

const alreadyEnrolled = () => new AppError(409, 'ALREADY_ENROLLED', 'Mahasiswa sudah terdaftar di kelas kuliah ini')

export async function enrollStudent(offeringId: string, studentProfileId: string, actor: Actor): Promise<ClassOfferingDetail> {
  try {
    return await db.transaction(async (tx) => {
      // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
      await classRowsShared(tx)
      const [offering] = await tx.select({ termId: classOfferings.termId, courseId: classOfferings.courseId, cohortId: classOfferings.cohortId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, offeringId)).for('share')
      if (!offering) throw offeringNotFound()
      await assertTermOpen(tx, offering.termId)
      if (offering.cancelledAt) throw cancelled()
      // Locking the student serialises two adds for the same person
      const [student] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, studentProfileId)).for('no key update')
      if (!student) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
      const { status } = await currentPeriod(tx, studentProfileId)
      if (!STUDYING_STATUSES.includes(status)) throw new AppError(400, 'STUDENT_NOT_STUDYING', notInHouseMessage(status))
      const rows = await tx
        .select({ id: enrollments.id, offeringId: enrollments.offeringId, leftReason: enrollments.leftReason, source: enrollments.source })
        .from(enrollments)
        .where(and(eq(enrollments.studentProfileId, studentProfileId), or(eq(enrollments.offeringId, offeringId), and(eq(enrollments.termId, offering.termId), eq(enrollments.courseId, offering.courseId)))))
      const own = rows.find((r) => r.offeringId === offeringId)
      if (own?.leftReason === null || own?.leftReason === 'status') throw alreadyEnrolled()
      // An earlier program's row in this class is the student's seat in it (students/classes.ts earlierEntries)
      const earlier = await tx.select({ id: enrollments.id }).from(enrollments)
        .where(and(inArray(enrollments.studentProfileId, earlierEntries(studentProfileId)), eq(enrollments.offeringId, offeringId), heldRow))
      if (earlier.length || rows.some((r) => r.offeringId !== offeringId && (r.leftReason === null || r.leftReason === 'status'))) throw new AppError(409, 'COURSE_ALREADY_TAKEN', 'Mahasiswa sudah mengambil mata kuliah ini di semester ini')
      // A course of no kurikulum of the student's programs (this entry or an earlier one, its own jurusan and level, any
      // semester) is a slip, which would then hold up Luluskan; a course the chain already held stays open for a retake
      const fits = firstRow(await tx.execute<{ ok: boolean }>(sql`select ${courseFitsChain(sql`${studentProfileId}::uuid`, offering.courseId)} as ok`))
      if (!fits.ok) throw new AppError(409, 'COURSE_NOT_IN_KURIKULUM', 'Mata kuliah ini tidak ada di kurikulum program mahasiswa ini.')
      // A retake (manual) is a hand add into a class of a kelas the student is not in, as invariants.ts reads it; one into
      // their own kelas's class is a kelas row and leaves with a later kelas move. Read under the student lock a kelas move takes.
      const [member] = await tx.select({ id: cohortMemberships.id }).from(cohortMemberships)
        .where(and(eq(cohortMemberships.studentProfileId, studentProfileId), eq(cohortMemberships.cohortId, offering.cohortId), isNull(cohortMemberships.endedAt)))
      // The earlier program's row taken out by hand from a class of the student's kelas was their seat: it comes back as
      // the seat (marked status, as Naik program left it), with its nilai, rather than a new empty row (removeEnrollment
      // kept its left_at, so its absensi days are as before)
      const [seat] = member && !own ? await tx.update(enrollments).set({ leftReason: 'status' }).where(and(inArray(enrollments.studentProfileId, earlierEntries(studentProfileId)),
        eq(enrollments.offeringId, offeringId), eq(enrollments.leftReason, 'removed'))).returning({ id: enrollments.id }) : []
      if (seat) {
        await recordAudit({ actorId: actor.id, action: 'enrollment.created', entityType: 'enrollment', entityId: seat.id, after: { offeringId, studentProfileId }, ip: actor.ip }, tx)
        return (await loadDetail(tx, offeringId))!
      }
      // A row Buat kelas kuliah made, back for a member of the kelas (Keluarkan then Tambah mahasiswa), stays one: it lists
      // them from the semester's start again, as before it was taken out (SAK-110)
      const source = member && own?.source === 'generated' ? 'generated' : member && own?.source !== 'manual' ? 'kelas' : 'manual'
      // Taken out earlier (by hand, a kelas move or a cancel): the same row comes back, so its history stays in one place
      const created = firstRow(own
        ? await tx.update(enrollments).set({ leftAt: null, leftReason: null, source }).where(eq(enrollments.id, own.id)).returning({ id: enrollments.id })
        : await tx.insert(enrollments).values({ studentProfileId, offeringId, source }).returning({ id: enrollments.id }))
      await recordAudit({ actorId: actor.id, action: 'enrollment.created', entityType: 'enrollment', entityId: created.id, after: { offeringId, studentProfileId }, ip: actor.ip }, tx)
      return (await loadDetail(tx, offeringId))!
    })
  } catch (err) {
    const e = pgError(err)
    if (e.code === '23505' && e.constraint === 'enrollments_student_offering_key') throw alreadyEnrolled()
    if (e.code === '23505' && e.constraint === 'enrollments_one_course_per_term') throw new AppError(409, 'COURSE_ALREADY_TAKEN', 'Mahasiswa sudah mengambil mata kuliah ini di semester ini')
    throw err
  }
}

/**
 * Refuses (NILAI_TERKUNCI) when one of `profileIds` is, or continued into, a Lulus entry: Luluskan counted its rows, so
 * taking one off a class would change a graduate's transkrip. Needs lockRounds, as Luluskan takes it.
 */
async function refuseLulusRows(tx: DbOrTx, profileIds: string[]): Promise<void> {
  const lulus = [...(await lockedByLulus(tx, [...new Set(profileIds)]))]
  if (!lulus.length) return
  const names = await tx.select({ name: users.name }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId)).where(inArray(studentProfiles.id, lulus)).orderBy(asc(users.name))
  throw new AppError(409, 'NILAI_TERKUNCI', `${[...new Set(names.map((n) => n.name))].join(', ')} sudah Lulus dengan nilai kelas kuliah ini, jadi tidak bisa dikeluarkan atau dibatalkan. Urungkan lulus dulu bila perlu.`)
}

export async function removeEnrollment(offeringId: string, enrollmentId: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    // The rounds lock first, as Luluskan and Simpan nilai take it, so a Lulus can't land on a row this takes off
    await lockRounds(tx)
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [offering] = await tx.select({ termId: classOfferings.termId }).from(classOfferings).where(eq(classOfferings.id, offeringId)).for('share')
    if (!offering) throw offeringNotFound()
    await assertTermOpen(tx, offering.termId)
    const [held] = await tx.select({ studentProfileId: enrollments.studentProfileId }).from(enrollments).where(and(eq(enrollments.id, enrollmentId), eq(enrollments.offeringId, offeringId), heldRow))
    if (held) await refuseLulusRows(tx, [held.studentProfileId])
    // The row stays, marked: a re-run of Buat kelas kuliah and a kelas rejoin then know staff took the student out
    const [row] = await tx
      // A row already marked keeps the day it left (a continued seat's absensi days come back with it, enrollStudent)
      .update(enrollments).set({ leftAt: sql`coalesce(${enrollments.leftAt}, now())`, leftReason: 'removed' })
      .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.offeringId, offeringId), heldRow))
      .returning({ studentProfileId: enrollments.studentProfileId })
    if (!row) throw new AppError(404, 'ENROLLMENT_NOT_FOUND', 'Data KRS tidak ditemukan')
    await recordAudit({ actorId: actor.id, action: 'enrollment.deleted', entityType: 'enrollment', entityId: enrollmentId, before: { offeringId, studentProfileId: row.studentProfileId }, ip: actor.ip }, tx)
  })
}

// The meetings (pertemuan) of one mata kuliah, cancelled or not, so its page can show them; a dosen only of their own
export async function offeringMeetings(id: string, viewer: SessionUser): Promise<Meeting[]> {
  const [o] = await db.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.id, id))
  if (!o) throw offeringNotFound()
  await assertCanRead(db, id, viewer)
  return listMeetings(db, id)
}

// The list a jadwal or dosen editor started from (`expected`) no longer matches the class's: someone saved in between
const staleClass = (what: 'Jadwal' | 'Dosen', expected: string[] | undefined, current: string[]) => {
  const sorted = (l: string[]) => [...l].sort().join('\n')
  if (expected && (expected.length !== current.length || sorted(expected) !== sorted(current))) {
    throw new AppError(409, 'STALE_CLASS', `${what} kelas kuliah ini baru diubah orang lain. Periksa yang tampil sekarang, lalu ubah lagi bila perlu. Tidak ada yang disimpan.`)
  }
}

// `expected`: the dosen the editor started from; left out, the save replaces whatever is there
export async function setLecturers(id: string, userIds: string[], actor: Actor, expected?: string[]): Promise<ClassOffering> {
  return db.transaction(async (tx) => {
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [locked] = await tx.select({ id: classOfferings.id, termId: classOfferings.termId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    await assertTermOpen(tx, locked.termId)
    if (locked.cancelledAt) throw cancelled()
    const before = await tx.select({ userId: offeringLecturers.userId }).from(offeringLecturers).where(eq(offeringLecturers.offeringId, id)).orderBy(asc(offeringLecturers.userId))
    staleClass('Dosen', expected, before.map((b) => b.userId))
    await assertActiveLecturers(tx, userIds)
    await tx.delete(offeringLecturers).where(eq(offeringLecturers.offeringId, id))
    if (userIds.length) await tx.insert(offeringLecturers).values(userIds.map((userId) => ({ offeringId: id, userId })))
    await recordAudit({ actorId: actor.id, action: 'class_offering.lecturers_changed', entityType: 'class_offering', entityId: id, before: { userIds: before.map((b) => b.userId) }, after: { userIds: [...userIds].sort() }, ip: actor.ip }, tx)
    await syncMeetings(tx, id, actor, undefined, undefined, before.map((b) => b.userId))
    return (await loadOffering(tx, id))!
  })
}

// notFound: no dosen to put on the class; several: no earlier dosen and more than one dosen has the mata kuliah on their list
export const FillLecturersResult = z.object({ filled: z.number().int(), notFound: z.number().int(), several: z.number().int() }).openapi('FillLecturersResult')
export type FillLecturersResult = z.infer<typeof FillLecturersResult>

/**
 * Isi dosen otomatis: every live class of the term with no dosen gets the active dosen of the latest earlier class of the
 * same course (latest term, then newest class) who still have that mata kuliah on their list (Database Dosen); failing
 * that, the one active dosen whose list has it. Several such dosen leave it empty for a person to pick. Classes that
 * already have a dosen are left alone.
 * No class-rows lock: nothing here touches enrollments or the active term, only offering_lecturers, which setLecturers
 * guards with the class row lock and the share lock on users, as this does.
 */
export async function fillLecturers(termId: string, actor: Actor): Promise<FillLecturersResult> {
  return db.transaction(async (tx) => {
    const [term] = await tx.select().from(terms).where(eq(terms.id, termId)).for('share')
    if (!term) throw termNotFound()
    await assertTermOpen(tx, termId)
    // Locked before their dosen are read, so a setLecturers on one of them finishes (or waits) first; id order avoids deadlocks
    const live = await tx.select({ id: classOfferings.id, courseId: classOfferings.courseId }).from(classOfferings)
      .where(and(eq(classOfferings.termId, termId), isNull(classOfferings.cancelledAt))).orderBy(asc(classOfferings.id)).for('update')
    const taught = new Set((await tx.select({ id: offeringLecturers.offeringId }).from(offeringLecturers).where(inArray(offeringLecturers.offeringId, live.map((o) => o.id)))).map((r) => r.id))
    const empty = live.filter((o) => !taught.has(o.id))
    if (!empty.length) return { filled: 0, notFound: 0, several: 0 }
    const earlier = (await tx
      .select({ offeringId: classOfferings.id, courseId: classOfferings.courseId, createdAt: classOfferings.createdAt, academicYear: terms.academicYear, kind: terms.kind, userId: offeringLecturers.userId })
      .from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).innerJoin(offeringLecturers, eq(offeringLecturers.offeringId, classOfferings.id))
      .where(and(inArray(classOfferings.courseId, [...new Set(empty.map((o) => o.courseId))]), isNull(classOfferings.cancelledAt))))
      .filter((r) => termRank(r) < termRank(term))
    // Classes made by one Buat mata kuliah share a createdAt, so the id is the last tie-break and the pick never depends on row order
    const latest = new Map<string, { offeringId: string; rank: number; at: number }>()
    for (const r of earlier) {
      const best = latest.get(r.courseId)
      const cand = { offeringId: r.offeringId, rank: termRank(r), at: r.createdAt.getTime() }
      if (!best || cand.rank > best.rank || (cand.rank === best.rank && (cand.at > best.at || (cand.at === best.at && cand.offeringId > best.offeringId)))) latest.set(r.courseId, cand)
    }
    const listed = await tx.select({ userId: employeeCourses.userId, courseId: employeeCourses.courseId }).from(employeeCourses)
      .where(inArray(employeeCourses.courseId, [...new Set(empty.map((o) => o.courseId))]))
    const onList = new Set(listed.map((r) => `${r.userId}:${r.courseId}`))
    const wanted = [...new Set([...earlier.filter((r) => latest.get(r.courseId)?.offeringId === r.offeringId).map((r) => r.userId), ...listed.map((r) => r.userId)])]
    // Locked, then checked in a second statement, so a dosen role Atur peran removed while this waited is seen (SAK-58)
    if (wanted.length) await tx.select({ id: users.id }).from(users).where(inArray(users.id, wanted)).orderBy(asc(users.id)).for('share')
    const active = new Set(wanted.length
      ? (await tx.select({ id: users.id }).from(users)
        .where(and(inArray(users.id, wanted), eq(users.isActive, true), exists(tx.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen'))))))).map((u) => u.id)
      : [])
    const rows: { offeringId: string; userId: string }[] = []
    const filled: { offeringId: string; userIds: string[] }[] = []
    let several = 0
    for (const o of empty) {
      const src = latest.get(o.courseId)
      let userIds = src ? earlier.filter((r) => r.offeringId === src.offeringId && active.has(r.userId) && onList.has(`${r.userId}:${o.courseId}`)).map((r) => r.userId).sort() : []
      if (!userIds.length) {
        userIds = listed.filter((r) => r.courseId === o.courseId && active.has(r.userId)).map((r) => r.userId)
        if (userIds.length > 1) several++
        if (userIds.length !== 1) continue
      }
      filled.push({ offeringId: o.id, userIds })
      rows.push(...userIds.map((userId) => ({ offeringId: o.id, userId })))
    }
    if (rows.length) {
      await tx.insert(offeringLecturers).values(rows)
      await recordAudit({ actorId: actor.id, action: 'class_offering.lecturers_filled', entityType: 'term', entityId: termId, after: { termId, filled }, ip: actor.ip }, tx)
      // These classes had no dosen, so an edited meeting with none takes theirs too (SAK-88)
      for (const f of filled) await syncMeetings(tx, f.offeringId, actor, undefined, undefined, [])
    }
    return { filled: filled.length, notFound: empty.length - filled.length - several, several }
  })
}

// `expected`: the rows the editor started from; left out, the save replaces whatever is there
export async function setSlots(id: string, slots: SlotInput[], actor: Actor, expected?: SlotKey[]): Promise<ClassOffering> {
  return db.transaction(async (tx) => {
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [locked] = await tx.select({ id: classOfferings.id, termId: classOfferings.termId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    await assertTermOpen(tx, locked.termId)
    if (locked.cancelledAt) throw cancelled()
    const before = (await loadOffering(tx, id))!.slots
    const key = (r: SlotKey) => `${r.day} ${r.startsAt} ${r.endsAt} ${r.roomId ?? ''}`
    staleClass('Jadwal', expected?.map(key), before.map(key))
    // Each room's name is copied next to its id; a room deleted meanwhile is refused (the share lock keeps the rest)
    const ids = [...new Set(slots.map((s) => s.roomId).filter((r): r is string => !!r))]
    const found = ids.length ? await tx.select({ id: rooms.id, name: rooms.name, isActive: rooms.isActive }).from(rooms).where(inArray(rooms.id, ids)).for('share') : []
    const names = new Map(found.map((r) => [r.id, r.name]))
    if (names.size !== ids.length) throw new AppError(400, 'ROOM_NOT_FOUND', 'Ada ruang yang tidak ditemukan. Muat ulang daftar ruang, lalu pilih lagi.')
    // A room switched off stays on the rows that already had it, and isn't chosen anew
    const off = found.find((r) => !r.isActive && !before.some((b) => b.roomId === r.id))
    if (off) throw roomInactive(off.name)
    await tx.delete(offeringSlots).where(eq(offeringSlots.offeringId, id))
    if (slots.length) await tx.insert(offeringSlots).values(slots.map((s) => ({ offeringId: id, ...s, room: s.roomId ? names.get(s.roomId)! : null })))
    await recordAudit({ actorId: actor.id, action: 'class_offering.schedule_changed', entityType: 'class_offering', entityId: id, before: { slots: before }, after: { slots }, ip: actor.ip }, tx)
    await syncMeetings(tx, id, actor)
    return (await loadOffering(tx, id))!
  })
}

const cancelled = classCancelled

/**
 * Batalkan kelas kuliah: the class stays, so Buat kelas kuliah doesn't make it again, and leaves every list and KRS. Its
 * students' rows are marked `cancelled`, so a course they then take in another class isn't counted twice.
 */
export async function cancelOffering(id: string, actor: Actor): Promise<ClassOffering> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [locked] = await tx.select({ termId: classOfferings.termId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    await assertTermOpen(tx, locked.termId)
    if (locked.cancelledAt) return (await loadOffering(tx, id))!
    await refuseLulusRows(tx, (await tx.select({ id: enrollments.studentProfileId }).from(enrollments).where(and(eq(enrollments.offeringId, id), heldRow))).map((r) => r.id))
    const before = (await loadDetail(tx, id))!
    await tx.update(classOfferings).set({ cancelledAt: sql`now()`, updatedAt: new Date() }).where(eq(classOfferings.id, id))
    // A row already marked status keeps its day (F10), which Pulihkan puts back with it
    await tx.update(enrollments).set({ leftAt: sql`coalesce(${enrollments.leftAt}, now())`, leftReason: 'cancelled' }).where(and(eq(enrollments.offeringId, id), heldRow))
    await recordAudit({ actorId: actor.id, action: 'class_offering.cancelled', entityType: 'class_offering', entityId: id, before, ip: actor.ip }, tx)
    return (await loadOffering(tx, id))!
  })
}

/** Pulihkan: the class is back, with the students it had when cancelled, except any who took the course elsewhere since, and the kelas's In house members who joined meanwhile */
// droppedLecturers: names of the dosen taken off because they were switched off (or lost the Dosen role) while it was cancelled
export const RestoredOffering = ClassOffering.extend({ droppedLecturers: z.array(z.string()) }).openapi('RestoredOffering')

export async function restoreOffering(id: string, actor: Actor): Promise<z.infer<typeof RestoredOffering>> {
  return db.transaction(async (tx) => {
    // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
    await classRowsShared(tx)
    const [locked] = await tx.select({ termId: classOfferings.termId, courseId: classOfferings.courseId, cohortId: classOfferings.cohortId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    await assertTermOpen(tx, locked.termId)
    if (!locked.cancelledAt) return { ...(await loadOffering(tx, id))!, droppedLecturers: [] }
    await tx.update(classOfferings).set({ cancelledAt: null, updatedAt: new Date() }).where(eq(classOfferings.id, id))
    // Switching a dosen off ignores cancelled classes, so one may have gone while this was cancelled; the share lock (as in
    // setLecturers) makes a switch-off running now either finish first, and be dropped here, or wait and see a live class
    const named = await tx.select({ id: users.id, name: users.name, isActive: users.isActive }).from(offeringLecturers)
      .innerJoin(users, eq(users.id, offeringLecturers.userId)).where(eq(offeringLecturers.offeringId, id)).orderBy(asc(users.id)).for('share', { of: users })
    const dosen = new Set(named.length ? (await tx.select({ id: userRoles.userId }).from(userRoles).where(and(inArray(userRoles.userId, named.map((u) => u.id)), eq(userRoles.role, 'dosen')))).map((r) => r.id) : [])
    const gone = named.filter((u) => !u.isActive || !dosen.has(u.id))
    if (gone.length) await tx.delete(offeringLecturers).where(and(eq(offeringLecturers.offeringId, id), inArray(offeringLecturers.userId, gone.map((u) => u.id))))
    // A later program's row in another class doesn't count: the earlier row stays in this one, marked (students/classes.ts earlierEntries)
    const elsewhere = tx.select({ one: sql`1` }).from(sql`${enrollments} as other`)
      .where(sql`other.student_profile_id = ${enrollments.studentProfileId} and other.term_id = ${locked.termId} and other.course_id = ${locked.courseId} and other.offering_id <> ${id} and (other.left_reason is null or other.left_reason = 'status')`)
    // A retake added by hand whose entry, or a later one in its chain, is Lulus stays cancelled: Luluskan checked that entry
    // without it, and it would come back counted with no nilai that can still be written (NILAI_TERKUNCI). A row from the
    // kelas comes back moved (Lulus ended the membership), so Urungkan lulus rejoins it. Luluskan key-shares this class row
    // first, so the Lulus read here is the one it committed.
    const cancelledOf = await tx.select({ studentProfileId: enrollments.studentProfileId }).from(enrollments).where(and(eq(enrollments.offeringId, id), eq(enrollments.leftReason, 'cancelled')))
    const lulus = [...(await lockedByLulus(tx, [...new Set(cancelledOf.map((r) => r.studentProfileId))]))]
    // Otherwise what happened while it was cancelled holds as if it had run (students/classes.ts): one who left the kelas while
    // In house is off the list (moved), unless a retake; one who left In house first is on it, marked (status), also through a
    // later kelas move or Lanjut program, and counted for Luluskan. Left In house: the first period after the last In house one.
    const inKelas = sql`exists (select 1 from ${cohortMemberships} m where m.student_profile_id = ${enrollments.studentProfileId} and m.cohort_id = ${locked.cohortId} and m.ended_at is null)`
    const studying = sql`(select cp.status from ${currentPeriods} cp where cp.student_profile_id = ${enrollments.studentProfileId}) = 'in_house'`
    const leftInHouseAt = sql`(select min(sp.created_at) from ${statusPeriods} sp where sp.student_profile_id = ${enrollments.studentProfileId}
      and sp.seq > coalesce((select max(i.seq) from ${statusPeriods} i where i.student_profile_id = ${enrollments.studentProfileId} and i.status = 'in_house'), 0))`
    const leftKelasAway = sql`exists (select 1 from ${cohortMemberships} m where m.student_profile_id = ${enrollments.studentProfileId} and m.cohort_id = ${locked.cohortId} and m.ended_at >= ${leftInHouseAt})`
    const ofLulus = lulus.length ? inArray(enrollments.studentProfileId, lulus) : sql`false`
    const reason = sql`case when ${ofLulus} then 'moved'::enrollment_left
      when ${enrollments.source} <> 'manual' and not ${inKelas} and (${studying} or not ${leftKelasAway}) then 'moved'::enrollment_left
      when not ${studying} then 'status'::enrollment_left end`
    const back = await tx.update(enrollments)
      .set({ leftAt: sql`case when ${reason} is null then null else ${enrollments.leftAt} end`, leftReason: reason })
      .where(and(eq(enrollments.offeringId, id), eq(enrollments.leftReason, 'cancelled'), notExists(elsewhere), lulus.length ? or(ne(enrollments.source, 'manual'), notInArray(enrollments.studentProfileId, lulus)) : undefined)).returning({ id: enrollments.id })
    // In house members who came into the kelas while it was cancelled join it now, as a live class would have taken them
    // (joinClasses: one taken out by hand stays out, an earlier program's row restored above is their seat)
    const members = await tx.select({ id: cohortMemberships.studentProfileId }).from(cohortMemberships)
      .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, cohortMemberships.studentProfileId))
      .where(and(eq(cohortMemberships.cohortId, locked.cohortId), isNull(cohortMemberships.endedAt), eq(currentPeriods.status, 'in_house')))
    // and carry the nilai of the row of the course they left this term (a kelas move while this was cancelled), as a move would
    let joined = 0
    const scoresMoved: ScoreMove[] = []
    for (const m of members) {
      const into = await joinClasses(tx, m.id, locked.cohortId, id)
      joined += into.length
      if (into.length) scoresMoved.push(...(await copyScores(tx, m.id, locked.termId, await lastLeftScored(tx, m.id, locked.termId, locked.courseId), into)))
    }
    // A dosen pengganti on one of its meetings to come is held to the same rule; named in the audit row too (audit 2026-12-09)
    const fromMeetings = await dropInactiveMeetingLecturers(tx, id)
    await recordAudit({ actorId: actor.id, action: 'class_offering.restored', entityType: 'class_offering', entityId: id, after: { studentsBack: back.length, ...(joined ? { studentsJoined: joined } : {}), ...(scoresMoved.length ? { scoresMoved } : {}), ...(gone.length ? { lecturersDropped: gone.map((u) => u.id) } : {}), ...(fromMeetings.length ? { meetingLecturersDropped: fromMeetings } : {}) }, ip: actor.ip }, tx)
    await syncMeetings(tx, id, actor)
    return { ...(await loadOffering(tx, id))!, droppedLecturers: [...new Set([...gone.map((u) => u.name), ...fromMeetings])] }
  })
}

// Active dosen; with `all`, also those switched off, which Perbaiki may name on a magang that has ended.
// With courseId, those who have that mata kuliah on their list come first, marked teaches.
export async function listLecturers(q: { search?: string; all?: '1'; courseId?: string; page: number; pageSize: number }) {
  const term = q.search?.trim() ? `%${q.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const where = and(
    q.all ? undefined : eq(users.isActive, true),
    exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen')))),
    term ? or(ilike(users.name, term), ilike(users.email, term)) : undefined,
  )
  const { total } = firstRow(await db.select({ total: count() }).from(users).where(where))
  // Training students this dosen supervises: their ongoing magang
  // (its own sql inside the parentheses, so drizzle keeps users.id qualified in a select with no join)
  const supervising = sql<number>`(${sql`select count(*) from ${magang} where ${magang.supervisorId} = ${users.id} and ${magang.endedAs} is null`})`.mapWith(Number)
  const teaches = q.courseId
    ? sql<boolean>`exists(${sql`select 1 from ${employeeCourses} where ${employeeCourses.userId} = ${users.id} and ${employeeCourses.courseId} = ${q.courseId}`})`.mapWith(Boolean)
    : sql<boolean>`false`.mapWith(Boolean)
  const items = await db.select({ id: users.id, name: users.name, email: users.email, supervising, active: users.isActive, teaches }).from(users).where(where)
    .orderBy(...(q.courseId ? [desc(teaches)] : []), asc(users.name), asc(users.id)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items, page: q.page, pageSize: q.pageSize, total }
}
