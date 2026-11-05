import { and, asc, count, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { LEVEL_SEMESTERS } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { cohortName } from '../cohorts/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { cohortMemberships, studentProfiles } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { Term, termView } from '../terms/service.ts'
import { terms } from '../terms/schema.ts'
import { classOfferings, enrollments } from './schema.ts'

// Phase 5 adds 'ojt'
export const STUDYING_STATUSES: StudentStatus[] = ['aktif']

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
    .innerJoin(studentProfiles, eq(studentProfiles.id, cohortMemberships.studentProfileId))
    .where(and(isNull(cohortMemberships.endedAt), inArray(studentProfiles.status, STUDYING_STATUSES)))
    .groupBy(cohortMemberships.cohortId)
  // ganjil comes before genap within a year
  const rank = (t: { academicYear: number; kind: string }) => t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0)
  const history = await db
    .select({ cohortId: classOfferings.cohortId, semester: classOfferings.semester, termId: terms.id, academicYear: terms.academicYear, kind: terms.kind })
    .from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(lte(terms.academicYear, term.academicYear))
  // Stored semester of the cohort's offerings in this term, and in the latest earlier term
  const here = new Map<string, number>()
  const before = new Map<string, { rank: number; semester: number }>()
  for (const h of history) {
    if (h.termId === termId) here.set(h.cohortId, h.semester)
    else if (rank(h) < rank(term) && rank(h) > (before.get(h.cohortId)?.rank ?? -1)) before.set(h.cohortId, { rank: rank(h), semester: h.semester })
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
      }
    }),
  }
}

export async function generateClasses(input: { termId: string; cohorts: { cohortId: string; semester: number }[] }, actor: Actor): Promise<GenerateClassesResult> {
  return db.transaction(async (tx) => {
    const [thisTerm] = await tx.select().from(terms).where(eq(terms.id, input.termId)).for('share')
    if (!thisTerm) throw termNotFound()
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

      if (semester > LEVEL_SEMESTERS[c.level as Level]) { skip('Semester melebihi jumlah semester jenjang'); continue }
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
      const rank = (t: { academicYear: number; kind: string }) => t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0)
      const storedHere = history.find((h) => h.termId === input.termId)?.semester
      if (storedHere !== undefined && semester !== storedHere) {
        skip(`Kelas kuliah semester ini sudah dibuat untuk semester ${storedHere}. Hapus dulu untuk mengganti semester.`)
        continue
      }
      const termRank = rank(thisTerm)

      const created = await tx
        .insert(classOfferings)
        .values(pkgCourses.map((p) => ({ termId: input.termId, cohortId, courseId: p.courseId, semester })))
        .onConflictDoNothing()
        .returning({ id: classOfferings.id })
      // Every offering the cohort has in this term, so a re-run also enrolls members who joined since
      const enrolled = await tx
        .insert(enrollments)
        .select(
          tx
            .select({ id: sql<string>`gen_random_uuid()`.as('id'), studentProfileId: studentProfiles.id, offeringId: classOfferings.id, createdAt: sql<Date>`now()`.as('created_at') })
            .from(studentProfiles)
            .innerJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), eq(cohortMemberships.cohortId, cohortId), isNull(cohortMemberships.endedAt)))
            .innerJoin(classOfferings, and(eq(classOfferings.termId, input.termId), eq(classOfferings.cohortId, cohortId)))
            .where(inArray(studentProfiles.status, STUDYING_STATUSES)),
        )
        .onConflictDoNothing()
        .returning({ id: enrollments.id })
      // A past term must not move the cohort backwards
      if (semester !== c.currentSemester && !history.some((h) => rank(h) > termRank)) await tx.update(cohorts).set({ currentSemester: semester, updatedAt: new Date() }).where(eq(cohorts.id, cohortId))
      items.push({ ...result, offeringsCreated: created.length, enrollmentsCreated: enrolled.length, skipped: null })
    }
    await recordAudit({ actorId: actor.id, action: 'class_offering.generated', entityType: 'term', entityId: input.termId, after: { items }, ip: actor.ip }, tx)
    return { items }
  })
}
