import { asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { cohortName } from '../cohorts/service.ts'
import { courses } from '../courses/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang, magangEndEnum, magangPlaces } from '../magang/schema.ts'
import { undoStepOf } from '../magang/service.ts'
import { MagangUndoStep } from '../magang/state.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { partners } from '../partners/schema.ts'
import { terms } from '../terms/schema.ts'
import { studentProfiles, studentStatusEnum } from './schema.ts'

const Level = z.enum(LEVELS)

export const StudentHistory = z.object({
  // Every entry of the student, oldest first
  programs: z.array(z.object({
    id: z.string(),
    level: Level,
    jurusan: z.object({ code: z.string(), name: z.string() }),
    intakeYear: z.number().int(),
    status: z.enum(studentStatusEnum.enumValues),
    statusSince: z.string().nullable(),
    // Only on the first entry: the program the student did before the system (Asal "Lanjut dari D1 (sebelum sistem)").
    // A later entry's asal is the entry before it in this list.
    cameFromLevel: Level.nullable(),
  })),
  // Classes of this entry and the ones before it in the chain, newest term first
  classes: z.array(z.object({
    enrollmentId: z.string(),
    profileId: z.string(),
    level: Level,
    term: z.object({ academicYear: z.number().int(), kind: z.enum(['ganjil', 'genap']) }),
    course: z.object({ code: z.string(), name: z.string() }),
    kelas: z.string().nullable(),
  })),
  // This entry's magang, newest first; each place oldest first, from the day it began (the magang's Mulai for the first,
  // null when unknown) to the next place's day or the magang's Selesai
  magang: z.array(z.object({
    id: z.string(),
    endedAs: z.enum(magangEndEnum.enumValues).nullable(),
    startedOn: z.string().nullable(),
    endedOn: z.string().nullable(),
    supervisor: z.object({ id: z.string(), name: z.string() }),
    places: z.array(z.object({ id: z.string(), partner: z.object({ id: z.string(), name: z.string() }), from: z.string().nullable(), to: z.string().nullable() })),
  })),
  // The last magang step Batalkan can undo on this entry (POST /api/magang/undo), or null
  magangUndo: MagangUndoStep.nullable(),
}).openapi('StudentHistory')
export type StudentHistory = z.infer<typeof StudentHistory>

// `id` is the program entry being viewed
export async function studentHistory(id: string): Promise<StudentHistory> {
  const [asked] = await db.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, id))
  if (!asked) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')

  const entries = await db
    .select({ id: studentProfiles.id, previousProfileId: studentProfiles.previousProfileId, level: studentProfiles.level, jurusan: { code: jurusan.code, name: jurusan.name }, intakeYear: studentProfiles.intakeYear, status: studentProfiles.status, statusSince: studentProfiles.statusSince, cameFromLevel: studentProfiles.cameFromLevel })
    .from(studentProfiles)
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(eq(studentProfiles.studentId, asked.studentId))
  // The chain is at most 3 entries, so walk it in memory: root first, then whoever continued from it
  const chain: typeof entries = []
  for (let next = entries.find((e) => !e.previousProfileId); next; next = entries.find((e) => e.previousProfileId === next!.id)) chain.push(next)
  const upToViewed = chain.slice(0, chain.findIndex((e) => e.id === id) + 1)

  const rows = await db
    .select({
      enrollmentId: enrollments.id, profileId: enrollments.studentProfileId, term: { academicYear: terms.academicYear, kind: terms.kind }, course: { code: courses.code, name: courses.name },
      cohort: { level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label, jurusanCode: jurusan.code },
    })
    .from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(inArray(enrollments.studentProfileId, upToViewed.map((e) => e.id)))
    .orderBy(asc(courses.code))
  const levelOf = new Map(upToViewed.map((e) => [e.id, e.level]))
  // Within a year the genap term follows the ganjil one
  const classes = rows
    .map(({ cohort, ...r }) => ({ ...r, level: levelOf.get(r.profileId)!, kelas: cohortName(cohort) }))
    .sort((a, b) => b.term.academicYear - a.term.academicYear || (a.term.kind === b.term.kind ? 0 : a.term.kind === 'genap' ? -1 : 1))

  const records = await db
    .select({ id: magang.id, endedAs: magang.endedAs, startedOn: magang.startedOn, endedOn: magang.endedOn, supervisor: { id: users.id, name: users.name } })
    .from(magang)
    .innerJoin(users, eq(users.id, magang.supervisorId))
    .where(eq(magang.studentProfileId, id))
    .orderBy(desc(magang.createdAt))
  const places = records.length
    ? await db
      .select({ id: magangPlaces.id, magangId: magangPlaces.magangId, partner: { id: partners.id, name: partners.name }, since: magangPlaces.since })
      .from(magangPlaces)
      .innerJoin(partners, eq(partners.id, magangPlaces.partnerId))
      .where(inArray(magangPlaces.magangId, records.map((m) => m.id)))
      .orderBy(sql`${magangPlaces.since} asc nulls first`)
    : []
  const withPlaces = records.map((m) => {
    const own = places.filter((p) => p.magangId === m.id)
    return { ...m, places: own.map((p, i) => ({ id: p.id, partner: p.partner, from: p.since ?? m.startedOn, to: own[i + 1]?.since ?? m.endedOn })) }
  })

  return { programs: chain.map(({ previousProfileId: _, ...p }) => p), classes, magang: withPlaces, magangUndo: await undoStepOf(db, id) }
}
