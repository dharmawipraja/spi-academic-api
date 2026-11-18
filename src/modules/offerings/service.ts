import { and, asc, count, desc, eq, exists, ilike, inArray, isNull, lte, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { LEVEL_SEMESTERS } from '../../types.ts'
import type { Actor, Level, SessionUser } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohortName } from '../cohorts/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang } from '../magang/schema.ts'
import { cohortMemberships, currentPeriods, studentProfiles, studentStatusEnum, students } from '../students/schema.ts'
import { currentPeriod } from '../students/periods.ts'
import { notInHouseMessage } from '../students/service.ts'
import type { StudentStatus } from '../students/schema.ts'
import { Term, lockActiveTerm, noActiveTerm, termRank, termView } from '../terms/service.ts'
import { terms } from '../terms/schema.ts'
import { classOfferings, enrollments, offeringLecturers, offeringSlots } from './schema.ts'

// Phase 5 adds 'ojt'
export const STUDYING_STATUSES: StudentStatus[] = ['in_house']

const CohortRef = z.object({ id: z.string(), name: z.string() })

export const ClassPlanRow = z.object({
  cohort: CohortRef,
  level: z.enum(['d1', 'd2', 'd3']),
  activeStudents: z.number().int(),
  currentSemester: z.number().int(),
  proposedSemester: z.number().int(),
  maxSemester: z.number().int(),
  generated: z.boolean(),
  packageCourses: z.number().int(),
  // Classes the kelas already has this term. Fewer than packageCourses on a generated kelas means a run would make the
  // rest again, a class staff deleted included
  existingClasses: z.number().int(),
}).openapi('ClassPlanRow')

export const ClassPlan = z.object({ term: Term, items: z.array(ClassPlanRow) }).openapi('ClassPlan')
export type ClassPlan = z.infer<typeof ClassPlan>

export const GenerateClassesResult = z.object({
  items: z.array(z.object({ cohort: CohortRef, semester: z.number().int(), offeringsCreated: z.number().int(), enrollmentsCreated: z.number().int(), skipped: z.string().nullable() })),
}).openapi('GenerateClassesResult')
export type GenerateClassesResult = z.infer<typeof GenerateClassesResult>

const termNotFound = () => new AppError(404, 'TERM_NOT_FOUND', 'Semester tidak ditemukan')
const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')

const pkgKey = (jurusanId: string, level: string, semester: number) => `${jurusanId}|${level}|${semester}`

export async function planClasses(termId: string): Promise<ClassPlan> {
  const [term] = await db.select().from(terms).where(eq(terms.id, termId))
  if (!term) throw termNotFound()

  const studying = await db
    .select({ cohortId: cohortMemberships.cohortId, n: count() })
    .from(cohortMemberships)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, cohortMemberships.studentProfileId))
    .where(and(isNull(cohortMemberships.endedAt), inArray(currentPeriods.status, STUDYING_STATUSES)))
    .groupBy(cohortMemberships.cohortId)
  // ganjil comes before genap within a year
  const history = await db
    .select({ cohortId: classOfferings.cohortId, semester: classOfferings.semester, termId: terms.id, academicYear: terms.academicYear, kind: terms.kind })
    .from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(lte(terms.academicYear, term.academicYear))
  // Stored semester of the cohort's offerings in this term, and in the latest earlier term
  const here = new Map<string, number>()
  const made = new Map<string, number>()
  const before = new Map<string, { rank: number; semester: number }>()
  for (const h of history) {
    if (h.termId === termId) made.set(h.cohortId, (made.get(h.cohortId) ?? 0) + 1)
    if (h.termId === termId) here.set(h.cohortId, h.semester)
    else if (termRank(h) < termRank(term) && termRank(h) > (before.get(h.cohortId)?.rank ?? -1)) before.set(h.cohortId, { rank: termRank(h), semester: h.semester })
  }
  const students = new Map(studying.map((r) => [r.cohortId, r.n]))

  const ids = [...new Set([...students.keys(), ...here.keys()])]
  if (!ids.length) return { term: termView(term), items: [] }
  const rows = await db
    .select({ id: cohorts.id, jurusanId: cohorts.jurusanId, jurusanCode: jurusan.code, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label, currentSemester: cohorts.currentSemester })
    .from(cohorts)
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(inArray(cohorts.id, ids))
    .orderBy(desc(cohorts.intakeYear), asc(jurusan.code), asc(cohorts.level), asc(cohorts.label))
  const sizes = new Map((await db
    .select({ jurusanId: curriculumPackages.jurusanId, level: curriculumPackages.level, semester: curriculumPackages.semester, n: count() })
    .from(curriculumPackages)
    .innerJoin(curriculumPackageCourses, eq(curriculumPackageCourses.packageId, curriculumPackages.id))
    .groupBy(curriculumPackages.jurusanId, curriculumPackages.level, curriculumPackages.semester)).map((r) => [pkgKey(r.jurusanId, r.level, r.semester), r.n]))

  return {
    term: termView(term),
    items: rows.map((r) => {
      const stored = here.get(r.id)
      const proposedSemester = stored ?? (before.has(r.id) ? before.get(r.id)!.semester + 1 : r.currentSemester)
      return {
        cohort: { id: r.id, name: cohortName({ ...r, jurusanCode: r.jurusanCode }) },
        level: r.level,
        activeStudents: students.get(r.id) ?? 0,
        currentSemester: r.currentSemester,
        proposedSemester,
        maxSemester: LEVEL_SEMESTERS[r.level],
        generated: stored !== undefined,
        packageCourses: sizes.get(pkgKey(r.jurusanId, r.level, proposedSemester)) ?? 0,
        existingClasses: made.get(r.id) ?? 0,
      }
    }),
  }
}

export async function generateClasses(input: { termId: string; cohorts: { cohortId: string; semester: number }[] }, actor: Actor): Promise<GenerateClassesResult> {
  return db.transaction(async (tx) => {
    const [thisTerm] = await tx.select().from(terms).where(eq(terms.id, input.termId)).for('share')
    if (!thisTerm) throw termNotFound()
    // A term that is already over is history: a run there may make missing classes, but takes nobody new into old ones.
    // Only the active term says which are over, so a run waits for one; the share lock holds it until this run ends.
    const active = await lockActiveTerm(tx)
    if (!active) throw noActiveTerm('Belum ada semester aktif. Aktifkan semester dulu di halaman Semester, lalu buat kelas kuliah.')
    const pastTerm = termRank(thisTerm) < termRank(active)
    // Id order, so two overlapping runs lock in the same order and cannot deadlock
    const ids = input.cohorts.map((c) => c.cohortId).sort()
    const locked = await tx
      .select({ id: cohorts.id, jurusanId: cohorts.jurusanId, jurusanCode: jurusan.code, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label, currentSemester: cohorts.currentSemester })
      .from(cohorts)
      .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
      .where(inArray(cohorts.id, ids))
      .orderBy(asc(cohorts.id))
      .for('update', { of: cohorts })
    const byId = new Map(locked.map((c) => [c.id, c]))
    if (byId.size !== new Set(ids).size) throw cohortNotFound()

    const items: GenerateClassesResult['items'] = []
    for (const { cohortId, semester } of input.cohorts) {
      const c = byId.get(cohortId)!
      const result = { cohort: { id: c.id, name: cohortName(c) }, semester, offeringsCreated: 0, enrollmentsCreated: 0 }
      const skip = (skipped: string) => items.push({ ...result, skipped })

      if (semester > LEVEL_SEMESTERS[c.level as Level]) { skip('Semester melebihi jumlah semester program'); continue }
      const pkgCourses = await tx
        .select({ courseId: curriculumPackageCourses.courseId })
        .from(curriculumPackages)
        .innerJoin(curriculumPackageCourses, eq(curriculumPackageCourses.packageId, curriculumPackages.id))
        .where(and(eq(curriculumPackages.jurusanId, c.jurusanId), eq(curriculumPackages.level, c.level), eq(curriculumPackages.semester, semester)))
      if (!pkgCourses.length) { skip(`Paket kurikulum semester ${semester} belum ada`); continue }
      const history = await tx
        .selectDistinct({ semester: classOfferings.semester, termId: terms.id, academicYear: terms.academicYear, kind: terms.kind })
        .from(classOfferings)
        .innerJoin(terms, eq(terms.id, classOfferings.termId))
        .where(eq(classOfferings.cohortId, cohortId))
      const storedHere = history.find((h) => h.termId === input.termId)?.semester
      if (storedHere !== undefined && semester !== storedHere) {
        skip(`Kelas kuliah semester ini sudah dibuat untuk semester ${storedHere}. Hapus dulu untuk mengganti semester.`)
        continue
      }
      const thisRank = termRank(thisTerm)

      const created = await tx
        .insert(classOfferings)
        .values(pkgCourses.map((p) => ({ termId: input.termId, cohortId, courseId: p.courseId, semester })))
        .onConflictDoNothing()
        .returning({ id: classOfferings.id })
      // Every member goes into the offerings made in this run. The cohort's older offerings only take members who hold none
      // of them yet (new in the kelas, or back from Cuti): a re-run must not put back a student staff took out of one class
      // by hand. A student who changes kelas is moved between the classes at that moment, so needs nothing here. In a past
      // term the older offerings take nobody.
      // The insert-select relies on the enrollments column list and defaults; revisit it when the table changes.
      // The first notExists skips students already holding the course in this term (any kelas), which also keeps re-runs idempotent.
      const held = alias(classOfferings, 'held')
      const ofKelas = alias(classOfferings, 'of_kelas')
      const madeNow = created.length ? inArray(classOfferings.id, created.map((o) => o.id)) : undefined
      const enrolled = pastTerm && !madeNow ? [] : await tx
        .insert(enrollments)
        .select(
          tx
            .select({ id: sql<string>`gen_random_uuid()`.as('id'), studentProfileId: studentProfiles.id, offeringId: classOfferings.id, createdAt: sql<Date>`now()`.as('created_at') })
            .from(studentProfiles)
            .innerJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), eq(cohortMemberships.cohortId, cohortId), isNull(cohortMemberships.endedAt)))
            .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
            .innerJoin(classOfferings, and(eq(classOfferings.termId, input.termId), eq(classOfferings.cohortId, cohortId)))
            .where(and(
              inArray(currentPeriods.status, STUDYING_STATUSES),
              notExists(
                tx.select({ one: sql`1` }).from(enrollments)
                  .innerJoin(held, eq(held.id, enrollments.offeringId))
                  .where(and(eq(enrollments.studentProfileId, studentProfiles.id), eq(held.termId, input.termId), eq(held.courseId, classOfferings.courseId))),
              ),
              or(
                madeNow,
                pastTerm ? undefined : notExists(
                  tx.select({ one: sql`1` }).from(enrollments)
                    .innerJoin(ofKelas, eq(ofKelas.id, enrollments.offeringId))
                    .where(and(eq(enrollments.studentProfileId, studentProfiles.id), eq(ofKelas.termId, input.termId), eq(ofKelas.cohortId, cohortId))),
                ),
              ),
            )),
        )
        .onConflictDoNothing()
        .returning({ id: enrollments.id })
      // A past term must not move the cohort backwards
      if (semester !== c.currentSemester && !history.some((h) => termRank(h) > thisRank)) await tx.update(cohorts).set({ currentSemester: semester, updatedAt: new Date() }).where(eq(cohorts.id, cohortId))
      items.push({ ...result, offeringsCreated: created.length, enrollmentsCreated: enrolled.length, skipped: null })
    }
    await recordAudit({ actorId: actor.id, action: 'class_offering.generated', entityType: 'term', entityId: input.termId, after: { items }, ip: actor.ip }, tx)
    return { items }
  })
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

export const ScheduleSlot = z.object({
  day: z.number().int().min(1).max(7),
  startsAt: z.string().regex(HHMM),
  endsAt: z.string().regex(HHMM),
  room: z.string().trim().max(50).nullable().transform((v) => v || null),
}).refine((s) => s.endsAt > s.startsAt, { message: 'Jam selesai harus setelah jam mulai', path: ['endsAt'] }).openapi('ScheduleSlot')
export type ScheduleSlot = z.infer<typeof ScheduleSlot>

export const ClassOffering = z.object({
  id: z.string(),
  term: z.object({ id: z.string(), name: z.string() }),
  semester: z.number().int(),
  cohort: CohortRef,
  course: z.object({ id: z.string(), code: z.string(), name: z.string(), sks: z.number().int() }),
  lecturers: z.array(z.object({ id: z.string(), name: z.string() })),
  slots: z.array(ScheduleSlot),
  studentCount: z.number().int(),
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
  })),
}).openapi('ClassOfferingDetail')
export type ClassOfferingDetail = z.infer<typeof ClassOfferingDetail>

export const LecturerOption = z.object({ id: z.string(), name: z.string(), email: z.string().nullable(), supervising: z.number().int(), active: z.boolean() }).openapi('LecturerOption')

const offeringNotFound = () => new AppError(404, 'CLASS_OFFERING_NOT_FOUND', 'Kelas kuliah tidak ditemukan')
const hhmm = (t: string) => t.slice(0, 5)

type Db = Pick<typeof db, 'select'>

// Views for the offerings matching `where`, in kelas name then course code order; lecturers, slots and counts are one query each
export async function offeringViews(tx: Db, where: ReturnType<typeof and>, page?: { limit: number; offset: number }): Promise<ClassOffering[]> {
  const query = tx
    .select({
      id: classOfferings.id, semester: classOfferings.semester, term: terms,
      cohortId: cohorts.id, jurusanCode: jurusan.code, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label,
      courseId: courses.id, code: courses.code, courseName: courses.name, sks: courses.sks,
    })
    .from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .where(where)
    .orderBy(asc(jurusan.code), asc(cohorts.level), desc(cohorts.intakeYear), asc(cohorts.label), asc(courses.code), asc(classOfferings.id))
  const rows = await (page ? query.limit(page.limit).offset(page.offset) : query)
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const [lecturers, slots, counts] = await Promise.all([
    tx.select({ offeringId: offeringLecturers.offeringId, id: users.id, name: users.name }).from(offeringLecturers).innerJoin(users, eq(users.id, offeringLecturers.userId)).where(inArray(offeringLecturers.offeringId, ids)).orderBy(asc(users.name), asc(users.id)),
    tx.select().from(offeringSlots).where(inArray(offeringSlots.offeringId, ids)).orderBy(asc(offeringSlots.day), asc(offeringSlots.startsAt), asc(offeringSlots.id)),
    // Only students still In house count: one who left for magang, Cuti, Keluar or Lulus keeps the row but is no longer in the room
    tx.select({ offeringId: enrollments.offeringId, n: count() }).from(enrollments).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, enrollments.studentProfileId))
      .where(and(inArray(enrollments.offeringId, ids), inArray(currentPeriods.status, STUDYING_STATUSES))).groupBy(enrollments.offeringId),
  ])
  return rows.map((r) => ({
    id: r.id,
    term: { id: r.term.id, name: termView(r.term).name },
    semester: r.semester,
    cohort: { id: r.cohortId, name: cohortName(r) },
    course: { id: r.courseId, code: r.code, name: r.courseName, sks: r.sks },
    lecturers: lecturers.filter((l) => l.offeringId === r.id).map((l) => ({ id: l.id, name: l.name })),
    slots: slots.filter((x) => x.offeringId === r.id).map((x) => ({ day: x.day, startsAt: hhmm(x.startsAt), endsAt: hhmm(x.endsAt), room: x.room })),
    studentCount: counts.find((c) => c.offeringId === r.id)?.n ?? 0,
  }))
}

export const loadOffering = async (tx: Db, id: string) => (await offeringViews(tx, eq(classOfferings.id, id)))[0]

export async function listOfferings(q: { termId: string; cohortId?: string; page: number; pageSize: number }) {
  const where = and(eq(classOfferings.termId, q.termId), q.cohortId ? eq(classOfferings.cohortId, q.cohortId) : undefined)
  const [{ total }] = await db.select({ total: count() }).from(classOfferings).where(where)
  const items = await offeringViews(db, where, { limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
  return { items, page: q.page, pageSize: q.pageSize, total }
}

async function loadDetail(tx: Db, id: string): Promise<ClassOfferingDetail | undefined> {
  const offering = await loadOffering(tx, id)
  if (!offering) return undefined
  const enrolled = await tx
    .select({ enrollmentId: enrollments.id, studentProfileId: studentProfiles.id, nim: students.nim, name: users.name, status: currentPeriods.status, jurusanCode: jurusan.code, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label })
    .from(enrollments)
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .leftJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt)))
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .leftJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(eq(enrollments.offeringId, id))
    .orderBy(asc(students.nim))
  return {
    ...offering,
    students: enrolled.map((s) => ({
      enrollmentId: s.enrollmentId, studentProfileId: s.studentProfileId, nim: s.nim, name: s.name, status: s.status,
      cohortName: s.label === null ? null : cohortName({ jurusanCode: s.jurusanCode!, level: s.level!, intakeYear: s.intakeYear!, label: s.label }),
    })),
  }
}

export async function getOffering(id: string, viewer: SessionUser): Promise<ClassOfferingDetail> {
  const staff = viewer.roles.includes('staf_akademik')
  const detail = await loadDetail(db, id)
  // Not theirs looks the same as missing, so existence isn't leaked
  if (!detail || (!staff && !detail.lecturers.some((l) => l.id === viewer.id))) throw offeringNotFound()
  return detail
}

const alreadyEnrolled = () => new AppError(409, 'ALREADY_ENROLLED', 'Mahasiswa sudah terdaftar di kelas kuliah ini')

export async function enrollStudent(offeringId: string, studentProfileId: string, actor: Actor): Promise<ClassOfferingDetail> {
  try {
    return await db.transaction(async (tx) => {
      const [offering] = await tx.select({ termId: classOfferings.termId, courseId: classOfferings.courseId }).from(classOfferings).where(eq(classOfferings.id, offeringId)).for('share')
      if (!offering) throw offeringNotFound()
      // Locking the student serialises two adds for the same person
      const [student] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, studentProfileId)).for('no key update')
      if (!student) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
      const { status } = await currentPeriod(tx, studentProfileId)
      if (!STUDYING_STATUSES.includes(status)) throw new AppError(400, 'STUDENT_NOT_STUDYING', notInHouseMessage(status))
      const held = await tx
        .select({ offeringId: enrollments.offeringId })
        .from(enrollments)
        .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
        .where(and(eq(enrollments.studentProfileId, studentProfileId), or(eq(enrollments.offeringId, offeringId), and(eq(classOfferings.termId, offering.termId), eq(classOfferings.courseId, offering.courseId)))))
      if (held.some((h) => h.offeringId === offeringId)) throw alreadyEnrolled()
      if (held.length) throw new AppError(409, 'COURSE_ALREADY_TAKEN', 'Mahasiswa sudah mengambil mata kuliah ini di semester ini')
      const [created] = await tx.insert(enrollments).values({ studentProfileId, offeringId }).returning({ id: enrollments.id })
      await recordAudit({ actorId: actor.id, action: 'enrollment.created', entityType: 'enrollment', entityId: created.id, after: { offeringId, studentProfileId }, ip: actor.ip }, tx)
      return (await loadDetail(tx, offeringId))!
    })
  } catch (err) {
    throw pgError(err).code === '23505' && pgError(err).constraint === 'enrollments_student_offering_key' ? alreadyEnrolled() : err
  }
}

export async function removeEnrollment(offeringId: string, enrollmentId: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(enrollments)
      .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.offeringId, offeringId)))
      .returning({ studentProfileId: enrollments.studentProfileId })
    if (!row) throw new AppError(404, 'ENROLLMENT_NOT_FOUND', 'Data KRS tidak ditemukan')
    await recordAudit({ actorId: actor.id, action: 'enrollment.deleted', entityType: 'enrollment', entityId: enrollmentId, before: { offeringId, studentProfileId: row.studentProfileId }, ip: actor.ip }, tx)
  })
}

export async function setLecturers(id: string, userIds: string[], actor: Actor): Promise<ClassOffering> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    if (userIds.length) {
      const ok = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, userIds), eq(users.isActive, true), exists(tx.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen'))))))
        .for('share', { of: users })
      if (ok.length !== new Set(userIds).size) throw new AppError(400, 'NOT_A_LECTURER', 'Ada dosen pengampu yang dipilih yang bukan dosen aktif. Muat ulang daftar dosen, lalu pilih lagi.')
    }
    const before = await tx.select({ userId: offeringLecturers.userId }).from(offeringLecturers).where(eq(offeringLecturers.offeringId, id)).orderBy(asc(offeringLecturers.userId))
    await tx.delete(offeringLecturers).where(eq(offeringLecturers.offeringId, id))
    if (userIds.length) await tx.insert(offeringLecturers).values(userIds.map((userId) => ({ offeringId: id, userId })))
    await recordAudit({ actorId: actor.id, action: 'class_offering.lecturers_changed', entityType: 'class_offering', entityId: id, before: { userIds: before.map((b) => b.userId) }, after: { userIds: [...userIds].sort() }, ip: actor.ip }, tx)
    return (await loadOffering(tx, id))!
  })
}

export async function setSlots(id: string, slots: ScheduleSlot[], actor: Actor): Promise<ClassOffering> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    const before = (await loadOffering(tx, id))!.slots
    await tx.delete(offeringSlots).where(eq(offeringSlots.offeringId, id))
    if (slots.length) await tx.insert(offeringSlots).values(slots.map((s) => ({ offeringId: id, ...s })))
    await recordAudit({ actorId: actor.id, action: 'class_offering.schedule_changed', entityType: 'class_offering', entityId: id, before: { slots: before }, after: { slots }, ip: actor.ip }, tx)
    return (await loadOffering(tx, id))!
  })
}

export async function deleteOffering(id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.id, id)).for('update')
    if (!locked) throw offeringNotFound()
    const before = (await loadDetail(tx, id))!
    await tx.delete(classOfferings).where(eq(classOfferings.id, id))
    await recordAudit({ actorId: actor.id, action: 'class_offering.deleted', entityType: 'class_offering', entityId: id, before, ip: actor.ip }, tx)
  })
}

// Active dosen; with `all`, also those switched off, which Perbaiki may name on a magang that has ended
export async function listLecturers(q: { search?: string; all?: '1'; page: number; pageSize: number }) {
  const term = q.search?.trim() ? `%${q.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const where = and(
    q.all ? undefined : eq(users.isActive, true),
    exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen')))),
    term ? or(ilike(users.name, term), ilike(users.email, term)) : undefined,
  )
  const [{ total }] = await db.select({ total: count() }).from(users).where(where)
  // Training students this dosen supervises: their ongoing magang
  // (its own sql inside the parentheses, so drizzle keeps users.id qualified in a select with no join)
  const supervising = sql<number>`(${sql`select count(*) from ${magang} where ${magang.supervisorId} = ${users.id} and ${magang.endedAs} is null`})`.mapWith(Number)
  const items = await db.select({ id: users.id, name: users.name, email: users.email, supervising, active: users.isActive }).from(users).where(where).orderBy(asc(users.name), asc(users.id)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items, page: q.page, pageSize: q.pageSize, total }
}
