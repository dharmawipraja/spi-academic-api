import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import { AppError } from '../../lib/errors.ts'
import { LEVELS, LEVEL_SEMESTERS, SEMESTER_KIND_LABELS, intakeRank, intakeTermName, nextKuliah, semesterKind, termRank } from '../../types.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { cohortMemberships, currentPeriods, studentProfiles } from '../students/schema.ts'
import { Term, assertTermOpen, lockActiveTerm, noActiveTerm, termView } from '../terms/service.ts'
import { terms } from '../terms/schema.ts'
import { carryLeftScores, earlierRow, heldRow, inOwnKurikulum, kelasPrograms, passedBefore, seatRow } from '../students/classes.ts'
import type { ScoreMove } from '../students/classes.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance } from './schema.ts'
import { COMPONENTS, score } from './nilai-math.ts'
import { CohortRef, STUDYING_STATUSES, termNotFound } from './service.ts'

// Buat kelas kuliah: the plan of what each kelas would get this semester, and the run that makes the classes and puts
// the kelas's In house members in them

const ClassPlanRow = z.object({
  cohort: CohortRef,
  // The programs of the kelas's members In house or on magang, in order; its classes are the courses of all their kurikulum
  programs: z.array(z.enum(LEVELS)),
  // Programs of the kelas whose kurikulum has no course for proposedSemester (one past its last semester isn't counted):
  // their students would sit in no class, so Siapkan semester says so even when another program's kurikulum is filled
  emptyPrograms: z.array(z.enum(LEVELS)),
  // Programs whose only members in the kelas are on Cuti: they get no classes (the owner, 2026-11-27), so Siapkan semester says so.
  // Run Buat kelas kuliah again once one comes back In house.
  cutiPrograms: z.array(z.enum(LEVELS)),
  activeStudents: z.number().int(),
  // Members away at a tempat magang: a kelas whose members are all on magang gets no classes this term
  trainingStudents: z.number().int(),
  // The kelas's semester before this term: its classes' in the latest earlier term, else the starting one set on the kelas
  currentSemester: z.number().int(),
  proposedSemester: z.number().int(),
  // For a kelas with no classes in this term or before, whose proposal is the semester typed on the kelas (it never moves
  // on by itself): the semester its intake reaches in this term, counted from the Ganjil of the intake year (Reguler) or
  // the Genap after it (Non-reguler). The page flags the two when they differ (SAK-92). Null with classes, and for a term
  // before the intake began
  intakeSemester: z.number().int().nullable(),
  maxSemester: z.number().int(),
  generated: z.boolean(),
  jurusanId: z.string(),
  // Kurikulum courses for proposedSemester with no class of this kelas this term (cancelled ones count as present),
  // counted by course so an extra class cannot hide a missing one. 0 when the kurikulum is empty
  missingCourses: z.number().int(),
  packageCourses: z.number().int(),
  // Classes the kelas already has this term, cancelled ones included (a run never makes those again). Fewer than
  // packageCourses on a generated kelas means the paket gained a course since
  existingClasses: z.number().int(),
  // emptyPrograms and packageCourses for each semester up to maxSemester, so a semester staff pick other than the
  // proposed one shows its own kurikulum state (SAK-41)
  bySemester: z.array(z.object({ semester: z.number().int(), emptyPrograms: z.array(z.enum(LEVELS)), packageCourses: z.number().int() })),
}).openapi('ClassPlanRow')

export const ClassPlan = z.object({ term: Term, items: z.array(ClassPlanRow) }).openapi('ClassPlan')
export type ClassPlan = z.infer<typeof ClassPlan>

export const GenerateClassesResult = z.object({
  items: z.array(z.object({ cohort: CohortRef, semester: z.number().int(), offeringsCreated: z.number().int(), enrollmentsCreated: z.number().int(), skipped: z.string().nullable() })),
}).openapi('GenerateClassesResult')
export type GenerateClassesResult = z.infer<typeof GenerateClassesResult>

const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')

const pkgKey = (jurusanId: string, level: string, semester: number) => `${jurusanId}|${level}|${semester}`

// The last semester any of the programs has; a kelas with none studying shows the longest program's
const lastSemester = (programs: Level[]) => programs.length ? Math.max(...programs.map((l) => LEVEL_SEMESTERS[l])) : LEVEL_SEMESTERS.d3

// The semester an intake reaches in a term: 1 in its first term (Reguler: the Ganjil of the intake year, Non-reguler: the
// Genap after it), one more for each term after; null before it began
const intakeSemester = (k: { intakeYear: number; intakeWave: IntakeWave }, term: { academicYear: number; kind: string }): number | null => {
  const n = termRank(term) - intakeRank(k) + 1
  return n >= 1 ? n : null
}

export async function planClasses(termId: string): Promise<ClassPlan> {
  const [term] = await db.select().from(terms).where(eq(terms.id, termId))
  if (!term) throw termNotFound()

  const members = await db
    .select({ cohortId: cohortMemberships.cohortId, status: currentPeriods.status, n: count() })
    .from(cohortMemberships)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, cohortMemberships.studentProfileId))
    .where(and(isNull(cohortMemberships.endedAt), inArray(currentPeriods.status, [...STUDYING_STATUSES, 'training'])))
    .groupBy(cohortMemberships.cohortId, currentPeriods.status)
  const studying = members.filter((m) => m.status !== 'training')
  const training = new Map(members.filter((m) => m.status === 'training').map((m) => [m.cohortId, m.n]))
  // ganjil comes before genap within a year
  const history = await db
    .select({ cohortId: classOfferings.cohortId, courseId: classOfferings.courseId, semester: classOfferings.semester, termId: terms.id, academicYear: terms.academicYear, kind: terms.kind })
    .from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(lte(terms.academicYear, term.academicYear))
  // Stored semester of the cohort's offerings in this term, and in the latest earlier term
  const here = new Map<string, number>()
  const hereCourses = new Map<string, Set<string>>()
  const made = new Map<string, number>()
  const before = new Map<string, { rank: number; semester: number }>()
  for (const h of history) {
    if (h.termId === termId) made.set(h.cohortId, (made.get(h.cohortId) ?? 0) + 1)
    if (h.termId === termId) {
      here.set(h.cohortId, h.semester)
      hereCourses.set(h.cohortId, (hereCourses.get(h.cohortId) ?? new Set()).add(h.courseId))
    }
    else if (termRank(h) < termRank(term) && termRank(h) > (before.get(h.cohortId)?.rank ?? -1)) before.set(h.cohortId, { rank: termRank(h), semester: h.semester })
  }
  const students = new Map(studying.map((r) => [r.cohortId, r.n]))

  const ids = [...new Set([...students.keys(), ...here.keys(), ...training.keys()])]
  if (!ids.length) return { term: termView(term), items: [] }
  const kelasRows = db
    .select({ id: cohorts.id, jurusanId: cohorts.jurusanId, jurusanCode: jurusan.code, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label, currentSemester: cohorts.currentSemester })
    .from(cohorts)
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(inArray(cohorts.id, ids))
    .orderBy(desc(cohorts.intakeYear), asc(jurusan.code), asc(cohorts.intakeWave), asc(cohorts.label))
  // A kelas whose intake begins after this term has no classes here, unless some were made before this rule (SAK-96)
  const rows = (await kelasRows).filter((r) => intakeRank(r) <= termRank(term) || here.has(r.id))
  const programs = await kelasPrograms(db, ids)
  const onCuti = await kelasPrograms(db, ids, ['cuti'])
  const pkgRows = await db
    .select({ jurusanId: curriculumPackages.jurusanId, level: curriculumPackages.level, semester: curriculumPackages.semester, courseId: curriculumPackageCourses.courseId })
    .from(curriculumPackages)
    .innerJoin(curriculumPackageCourses, eq(curriculumPackageCourses.packageId, curriculumPackages.id))
  const pkgCourseIds = new Map<string, string[]>()
  for (const r of pkgRows) pkgCourseIds.set(pkgKey(r.jurusanId, r.level, r.semester), [...(pkgCourseIds.get(pkgKey(r.jurusanId, r.level, r.semester)) ?? []), r.courseId])

  return {
    term: termView(term),
    items: rows.map((r) => {
      const stored = here.get(r.id)
      const own = programs.get(r.id) ?? []
      const last = before.get(r.id)
      const proposedSemester = stored ?? (last ? nextKuliah(last, termRank(term), own, students.get(r.id) ?? 0) : r.currentSemester)
      const coursesIn = (n: number) => [...new Set(own.flatMap((l) => pkgCourseIds.get(pkgKey(r.jurusanId, l, n)) ?? []))]
      const emptyIn = (n: number) => own.filter((l) => semesterKind(l, n) === 'kuliah' && !pkgCourseIds.get(pkgKey(r.jurusanId, l, n))?.length)
      const pkg = coursesIn(proposedSemester)
      return {
        cohort: { id: r.id, name: r.label },
        programs: own,
        cutiPrograms: (onCuti.get(r.id) ?? []).filter((l) => !own.includes(l)),
        emptyPrograms: emptyIn(proposedSemester),
        activeStudents: students.get(r.id) ?? 0,
        trainingStudents: training.get(r.id) ?? 0,
        // As the Kelas page reads it: this term's classes once made, else the latest earlier ones, else the starting semester
        currentSemester: here.get(r.id) ?? before.get(r.id)?.semester ?? r.currentSemester,
        proposedSemester,
        intakeSemester: stored === undefined && !last ? intakeSemester(r, term) : null,
        maxSemester: lastSemester(own),
        generated: stored !== undefined,
        jurusanId: r.jurusanId,
        missingCourses: pkg.filter((c) => !hereCourses.get(r.id)?.has(c)).length,
        packageCourses: pkg.length,
        existingClasses: made.get(r.id) ?? 0,
        bySemester: Array.from({ length: lastSemester(own) }, (_, i) => ({ semester: i + 1, emptyPrograms: emptyIn(i + 1), packageCourses: coursesIn(i + 1).length })),
      }
    }),
  }
}

export async function generateClasses(input: { termId: string; cohorts: { cohortId: string; semester: number }[] }, actor: Actor): Promise<GenerateClassesResult> {
  return db.transaction(async (tx) => {
    // Before any term row: Aktifkan takes the class-rows lock first, then the terms (db/locks.ts)
    await classRowsShared(tx)
    const [thisTerm] = await tx.select().from(terms).where(eq(terms.id, input.termId)).for('share')
    if (!thisTerm) throw termNotFound()
    // A closed term is history. A run waits for an active term, which says which classes a kelas move or a status change
    // reaches; the share lock holds it until this run ends.
    await assertTermOpen(tx, input.termId)
    const active = await lockActiveTerm(tx)
    if (!active) throw noActiveTerm('Belum ada semester yang berjalan. Mulai semester dulu, lalu buat kelas kuliahnya.')
    // Id order, so two overlapping runs lock in the same order and cannot deadlock
    const ids = input.cohorts.map((c) => c.cohortId).sort()
    const locked = await tx
      .select({ id: cohorts.id, jurusanId: cohorts.jurusanId, label: cohorts.label, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave })
      .from(cohorts)
      .where(inArray(cohorts.id, ids))
      .orderBy(asc(cohorts.id))
      .for('update')
    const byId = new Map(locked.map((c) => [c.id, c]))
    if (byId.size !== new Set(ids).size) throw cohortNotFound()
    const programsOf = await kelasPrograms(tx, ids)
    // Every class of these kelas this term, in one statement and id order, as Isi dosen otomatis locks the term's: locked kelas
    // by kelas in request order, the two could deadlock
    await tx.select({ id: classOfferings.id }).from(classOfferings).where(and(inArray(classOfferings.cohortId, ids), eq(classOfferings.termId, input.termId))).orderBy(asc(classOfferings.id)).for('update')

    const items: GenerateClassesResult['items'] = []
    const replaced: { cohortId: string; offeringsDeleted: number; offeringIds: string[] }[] = []
    const scoresMoved: ScoreMove[] = []
    for (const { cohortId, semester } of input.cohorts) {
      const c = byId.get(cohortId)!
      const result = { cohort: { id: c.id, name: c.label }, semester, offeringsCreated: 0, enrollmentsCreated: 0 }
      const skip = (skipped: string) => items.push({ ...result, skipped })

      const programs = programsOf.get(cohortId) ?? []
      if (intakeRank(c) > termRank(thisTerm)) { skip(`Kelas ini baru mulai kuliah di ${intakeTermName(c)}, setelah semester ini, jadi belum mendapat kelas kuliah.`); continue }
      if (!programs.length) { skip('Kelas ini belum punya mahasiswa In house atau Magang'); continue }
      if (semester > lastSemester(programs)) { skip('Semester melebihi jumlah semester program'); continue }
      // The courses of every program's kurikulum, once each; a student then joins only their own program's (inOwnKurikulum)
      const pkgCourses = await tx
        .selectDistinct({ courseId: curriculumPackageCourses.courseId })
        .from(curriculumPackages)
        .innerJoin(curriculumPackageCourses, eq(curriculumPackageCourses.packageId, curriculumPackages.id))
        .where(and(eq(curriculumPackages.jurusanId, c.jurusanId), inArray(curriculumPackages.level, programs), eq(curriculumPackages.semester, semester)))
      if (!pkgCourses.length) {
        const kinds = [...new Set(programs.map((l) => semesterKind(l, semester)).filter((k) => k !== undefined))]
        skip(kinds.length && !kinds.includes('kuliah')
          ? `Semester ${semester} adalah semester ${kinds.map((k) => SEMESTER_KIND_LABELS[k]).join(' dan ')} untuk program kelas ini, tanpa kelas kuliah`
          : `Kurikulum semester ${semester} masih kosong`)
        continue
      }
      const history = await tx
        .selectDistinct({ semester: classOfferings.semester, termId: terms.id, academicYear: terms.academicYear, kind: terms.kind })
        .from(classOfferings)
        .innerJoin(terms, eq(terms.id, classOfferings.termId))
        .where(eq(classOfferings.cohortId, cohortId))
      const storedHere = history.find((h) => h.termId === input.termId)?.semester
      if (storedHere !== undefined && semester !== storedHere) {
        // Another semester number only once every class of that run is cancelled: those go, with the rows they had. Locked
        // above, before the check, so a Pulihkan of one either lands first and is seen live here, or waits and finds it gone.
        const made = await tx.select({ cancelledAt: classOfferings.cancelledAt }).from(classOfferings)
          .where(and(eq(classOfferings.cohortId, cohortId), eq(classOfferings.termId, input.termId)))
        if (made.some((o) => !o.cancelledAt)) {
          skip(`Kelas kuliah di kelas ini sudah dibuat untuk semester ke-${storedHere}. Batalkan semua kelas kuliahnya dulu untuk menggantinya ke semester ke-${semester}.`)
          continue
        }
        // Their meetings' absensi is a record of classes that happened: those mata kuliah stay, so this kelas is skipped
        const filled = await tx.select({ id: meetingAttendance.meetingId }).from(meetingAttendance)
          .innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
          .where(and(eq(classOfferings.cohortId, cohortId), eq(classOfferings.termId, input.termId))).limit(1)
        if (filled.length) {
          skip(`Kelas kuliah di kelas ini yang dibatalkan sudah ada absensinya, jadi tidak bisa diganti ke semester ke-${semester}.`)
          continue
        }
        // Nilai too: any row of those classes, whatever its left_reason (cancelled ones are all marked), would go with the delete
        const scored = await tx.select({ id: enrollments.id }).from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
          .where(and(eq(classOfferings.cohortId, cohortId), eq(classOfferings.termId, input.termId), or(...COMPONENTS.map((k) => isNotNull(score(k)))))).limit(1)
        if (scored.length) {
          skip(`Kelas kuliah di kelas ini yang dibatalkan sudah ada nilainya, jadi tidak bisa diganti ke semester ke-${semester}.`)
          continue
        }
        // Named in the audit row: their jadwal, meetings and dosen go with them (audit 2026-12-09)
        const gone = await tx.delete(classOfferings).where(and(eq(classOfferings.cohortId, cohortId), eq(classOfferings.termId, input.termId))).returning({ id: classOfferings.id })
        replaced.push({ cohortId, offeringsDeleted: gone.length, offeringIds: gone.map((g) => g.id) })
      }

      const created = await tx
        .insert(classOfferings)
        .values(pkgCourses.map((p) => ({ termId: input.termId, cohortId, courseId: p.courseId, semester })))
        .onConflictDoNothing()
        .returning({ id: classOfferings.id })
      // Every member goes into the offerings made in this run. The cohort's older offerings only take members who have no
      // row in any of them yet: a re-run must not put back a student taken out by hand. Kelas moves and status changes
      // keep rows in step themselves (students/classes.ts). Cancelled classes take nobody.
      // The insert-select names every enrollments column in table order (drizzle requires it); revisit it when the table changes.
      // A course the student's programs passed in an earlier term is left out (passedBefore). The first notExists skips students
      // already holding the course in this term (any kelas), or whose earlier program holds this very class
      // (students/classes.ts earlierEntries), which also keeps re-runs idempotent.
      const held = alias(classOfferings, 'held')
      const ofKelas = alias(classOfferings, 'of_kelas')
      const madeNow = created.length ? inArray(classOfferings.id, created.map((o) => o.id)) : undefined
      // A member who came into the kelas after its first run this term holds only kelas rows here: a class added now lists
      // them from when they joined (meetings.ts listedOn), as their other classes do, not from the semester's start. One with no
      // kelas rows at all is listed from the start of their membership, but only when a class of this kelas this term was made
      // before it began: without that test every member of a first run would count as a late joiner.
      const joined = sql`(select case when bool_or(je.source = 'generated') then null when count(*) > 0 then min(je.created_at)
          when exists (select 1 from ${classOfferings} eo where eo.cohort_id = ${cohortId} and eo.term_id = ${input.termId} and eo.created_at < ${cohortMemberships.startedAt})
          then ${cohortMemberships.startedAt} end
        from ${enrollments} je join ${classOfferings} jo on jo.id = je.offering_id
        where je.student_profile_id = ${studentProfiles.id} and jo.cohort_id = ${cohortId} and jo.term_id = ${input.termId} and je.source <> 'manual')`
      const enrolled = await tx
        .insert(enrollments)
        .select(
          tx
            .select({
              id: sql<string>`gen_random_uuid()`.as('id'), studentProfileId: studentProfiles.id, offeringId: classOfferings.id,
              termId: classOfferings.termId, courseId: classOfferings.courseId, source: sql<'generated' | 'kelas'>`(case when ${joined} is null then 'generated' else 'kelas' end)::enrollment_source`.as('source'),
              leftAt: sql<null>`null::timestamptz`.as('left_at'), leftReason: sql<null>`null::enrollment_left`.as('left_reason'),
              scoreKehadiran: sql<null>`null::numeric`.as('score_kehadiran'), scoreTugas: sql<null>`null::numeric`.as('score_tugas'), scoreSikap: sql<null>`null::numeric`.as('score_sikap'),
              scorePraktik: sql<null>`null::numeric`.as('score_praktik'), scoreUjian: sql<null>`null::numeric`.as('score_ujian'),
              scoredById: sql<null>`null::uuid`.as('scored_by_id'), scoredAt: sql<null>`null::timestamptz`.as('scored_at'), createdAt: sql<Date>`coalesce(${joined}, now())`.as('created_at'),
            })
            .from(studentProfiles)
            .innerJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), eq(cohortMemberships.cohortId, cohortId), isNull(cohortMemberships.endedAt)))
            .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
            .innerJoin(classOfferings, and(eq(classOfferings.termId, input.termId), eq(classOfferings.cohortId, cohortId), isNull(classOfferings.cancelledAt)))
            .where(and(
              inArray(currentPeriods.status, STUDYING_STATUSES),
              inOwnKurikulum(studentProfiles.id),
              sql`not ${passedBefore(studentProfiles.id, classOfferings.courseId, classOfferings.termId)}`,
              notExists(
                tx.select({ one: sql`1` }).from(enrollments)
                  .innerJoin(held, eq(held.id, enrollments.offeringId))
                  .where(and(or(and(eq(enrollments.studentProfileId, studentProfiles.id), heldRow), and(earlierRow(studentProfiles.id), eq(held.id, classOfferings.id), seatRow)), eq(held.termId, input.termId), eq(held.courseId, classOfferings.courseId))),
              ),
              or(
                madeNow,
                notExists(
                  tx.select({ one: sql`1` }).from(enrollments)
                    .innerJoin(ofKelas, eq(ofKelas.id, enrollments.offeringId))
                    .where(and(eq(enrollments.studentProfileId, studentProfiles.id), eq(ofKelas.termId, input.termId), eq(ofKelas.cohortId, cohortId))),
                ),
              ),
            )),
        )
        .onConflictDoNothing()
        .returning({ profileId: enrollments.studentProfileId, offeringId: enrollments.offeringId })
      // A member who came from a kelas with the course, before this one had a class of it, brings the nilai left there (SAK-115)
      scoresMoved.push(...(await carryLeftScores(tx, input.termId, enrolled)))
      items.push({ ...result, offeringsCreated: created.length, enrollmentsCreated: enrolled.length, skipped: null })
    }
    await recordAudit({ actorId: actor.id, action: 'class_offering.generated', entityType: 'term', entityId: input.termId, after: { items, ...(replaced.length && { replaced }), ...(scoresMoved.length && { scoresMoved }) }, ip: actor.ip }, tx)
    return { items }
  })
}
