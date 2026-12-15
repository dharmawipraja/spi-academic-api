import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { IsoDay, IsoInstant } from '../../lib/openapi.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { INTAKE_WAVES, LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { courses } from '../courses/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang, magangEndEnum, magangPlaces } from '../magang/schema.ts'
import { undoStepOf } from '../magang/service.ts'
import { MagangUndoStep } from '../magang/state.ts'
import { cohorts } from '../cohorts/schema.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { ClassOffering, offeringViews } from '../offerings/service.ts'
import { partners } from '../partners/schema.ts'
import { termKindEnum, termStartedSql, terms } from '../terms/schema.ts'
import { continuedAsSql, heldRow } from './classes.ts'
import { fixRefusal } from './periods.ts'
import { cohortMemberships, currentPeriods, statusPeriods, studentProfiles, studentStatusEnum } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

const Level = z.enum(LEVELS)

export const StudentHistory = z.object({
  // Every entry of the student, oldest first
  programs: z.array(z.object({
    id: z.string(),
    level: Level,
    jurusan: z.object({ code: z.string(), name: z.string() }),
    intakeYear: z.number().int(),
    intakeWave: z.enum(INTAKE_WAVES),
    status: z.enum(studentStatusEnum.enumValues),
    statusSince: IsoDay.nullable(),
    // Only on the first entry: the program the student did before the system (Asal "Lanjut dari D1 (sebelum sistem)").
    // A later entry's asal is the entry before it in this list.
    cameFromLevel: Level.nullable(),
  })),
  // Classes of this entry and the ones before it in the chain, newest term first
  classes: z.array(z.object({
    enrollmentId: z.string(),
    profileId: z.string(),
    level: Level,
    // started: Mulai semester has run (termStartedSql); a term not started yet holds the classes made ahead for it
    term: z.object({ academicYear: z.number().int(), kind: z.enum(termKindEnum.enumValues), started: z.boolean() }),
    course: z.object({ code: z.string(), name: z.string() }),
    // The student stopped attending mid-term (magang, Cuti, Keluar, or Lanjut program into another kelas): the row is kept,
    // marked, as the class list shows it ("berhenti ikut"). A row a later program still sits on (continuedAs) is not left.
    left: z.boolean(),
    lecturers: ClassOffering.shape.lecturers,
    slots: ClassOffering.shape.slots,
  })),
  // Riwayat kelas: every kelas this entry and the ones before it in the chain were in, newest first. endedOn null: in it now.
  // endedBy: moved (into another kelas at the same moment), lulus or naik_program (the step that ended it), or removed
  // (Kelas emptied, or Urungkan lanjut program found the kelas no longer fit)
  kelas: z.array(z.object({
    profileId: z.string(),
    level: Level,
    cohort: z.object({ id: z.string(), name: z.string() }),
    // null: the kelas the program began in, written with the entry (made or imported); that row's own time is not the day
    // the student joined, so it is left out
    startedAt: IsoInstant.nullable(),
    // The WITA day it ended, null while in it: the day of the Lulus or Naik program that ended it, not the row's own time,
    // which can be later (migration 0012 closed the kelas of those already Lulus when it ran); a move or Keluar dari kelas
    // ends on its own day
    endedOn: IsoDay.nullable(),
    endedBy: z.enum(['moved', 'lulus', 'naik_program', 'removed']).nullable(),
  })),
  // This entry's magang, newest first; Mulai is the first place's day. Each place oldest first, from the day it began
  // (null only on an imported magang's first place) to the next place's day or the magang's end (Kembali or Berhenti)
  magang: z.array(z.object({
    id: z.string(),
    endedAs: z.enum(magangEndEnum.enumValues).nullable(),
    startedOn: IsoDay.nullable(),
    endedOn: IsoDay.nullable(),
    supervisor: z.object({ id: z.string(), name: z.string() }),
    // movedBy: the dosen whose own Pindah tempat made this place ("Dipindah oleh ..."), null otherwise
    places: z.array(z.object({ id: z.string(), partner: z.object({ id: z.string(), name: z.string() }), from: z.string().nullable(), to: z.string().nullable(), movedBy: z.object({ name: z.string() }).nullable() })),
  })),
  // The last magang step Urungkan can undo on this entry (POST /api/magang/undo), or null
  magangUndo: MagangUndoStep.nullable(),
  // This entry's Riwayat status, newest first: who recorded each (from the audit row written with it; null for the
  // seeds), and whether Perbaiki on the status card may move it (PATCH /api/students/{id}/periods/{periodId})
  periods: z.array(z.object({
    id: z.string(),
    status: z.enum(studentStatusEnum.enumValues),
    startedOn: IsoDay.nullable(),
    reason: z.string().nullable(),
    by: z.string().nullable(),
    editable: z.boolean(),
  })),
}).openapi('StudentHistory')
export type StudentHistory = z.infer<typeof StudentHistory>

// `id` is the program entry being viewed
export async function studentHistory(id: string): Promise<StudentHistory> {
  const [asked] = await db.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, id))
  if (!asked) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')

  const entries = await db
    .select({ id: studentProfiles.id, previousProfileId: studentProfiles.previousProfileId, level: studentProfiles.level, jurusan: { code: jurusan.code, name: jurusan.name }, intakeYear: studentProfiles.intakeYear, intakeWave: studentProfiles.intakeWave, status: currentPeriods.status, statusSince: currentPeriods.since, cameFromLevel: studentProfiles.cameFromLevel })
    .from(studentProfiles)
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .where(eq(studentProfiles.studentId, asked.studentId))
  // The chain is at most 3 entries, so walk it in memory: root first, then whoever continued from it
  const chain: typeof entries = []
  for (let next = entries.find((e) => !e.previousProfileId); next; next = entries.find((e) => e.previousProfileId === next!.id)) chain.push(next)
  const upToViewed = chain.slice(0, chain.findIndex((e) => e.id === id) + 1)

  const rows = await db
    .select({
      enrollmentId: enrollments.id, profileId: enrollments.studentProfileId, offeringId: enrollments.offeringId, term: { academicYear: terms.academicYear, kind: terms.kind, started: sql<boolean>`${termStartedSql}`.mapWith(Boolean) }, course: { code: courses.code, name: courses.name },
      left: sql<boolean>`coalesce(${enrollments.leftReason} = 'status' and ${continuedAsSql} is null, false)`.mapWith(Boolean),
    })
    .from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    // Classes the entry sat in, or left mid-term because of a status; not ones it moved out of, was taken out of, or cancelled
    .where(and(inArray(enrollments.studentProfileId, upToViewed.map((e) => e.id)), heldRow, isNull(classOfferings.cancelledAt)))
    .orderBy(asc(courses.code))
  const levelOf = new Map(upToViewed.map((e) => [e.id, e.level]))
  // Dosen and jadwal as the Kelas Kuliah page shows them
  const views = new Map(rows.length ? (await offeringViews(db, inArray(classOfferings.id, rows.map((r) => r.offeringId)))).map((v) => [v.id, v]) : [])
  // Within a year the genap term follows the ganjil one
  const classes = rows
    .map(({ offeringId, ...r }) => ({ ...r, level: levelOf.get(r.profileId)!, lecturers: views.get(offeringId)!.lecturers, slots: views.get(offeringId)!.slots }))
    .sort((a, b) => b.term.academicYear - a.term.academicYear || (a.term.kind === b.term.kind ? 0 : a.term.kind === 'genap' ? -1 : 1))

  // A move ends one membership and starts the next in one transaction (same now()); Lulus and Naik program end it with the
  // period they add (same now() again), and the Lulus backfill (migration 0012) after it, so the latest period by then names it
  const moved = sql`exists (select 1 from cohort_memberships n where n.student_profile_id = ${cohortMemberships.studentProfileId} and n.started_at = ${cohortMemberships.endedAt})`
  // The step that ended it: the entry's latest period made by then, when that is Lulus or Naik program
  const endingStep = (column: SQL) => sql`(select ${column} from status_periods sp where sp.student_profile_id = ${cohortMemberships.studentProfileId} and sp.created_at <= ${cohortMemberships.endedAt}
    and sp.status in ('lulus', 'naik_program') and not exists (select 1 from status_periods l where l.student_profile_id = sp.student_profile_id and l.created_at <= ${cohortMemberships.endedAt} and l.seq > sp.seq)
    limit 1)`
  const memberships = await db
    .select({
      profileId: cohortMemberships.studentProfileId, cohort: { id: cohorts.id, name: cohorts.label },
      // shortcut: "written with the entry" is the entry's first kelas, within a minute of it (the seeds write the two in
      // separate statements); a kelas set later than that keeps its day. Upgrade to a column if staff need the real day a student joined.
      startedAt: sql<Date | null>`case when ${cohortMemberships.startedAt} < (select p.created_at from student_profiles p where p.id = ${cohortMemberships.studentProfileId}) + interval '1 minute'
        and not exists (select 1 from cohort_memberships e where e.student_profile_id = ${cohortMemberships.studentProfileId} and e.started_at < ${cohortMemberships.startedAt})
        then null else ${cohortMemberships.startedAt} end`.mapWith((v: string | Date | null) => (v === null ? null : new Date(v))),
      endedBy: sql<'moved' | 'lulus' | 'naik_program' | 'removed' | null>`case when ${cohortMemberships.endedAt} is null then null
        when ${moved} then 'moved' else coalesce(${endingStep(sql`sp.status::text`)}, 'removed') end`,
      endedOn: sql<string | null>`case when ${cohortMemberships.endedAt} is null then null
        else coalesce(case when not ${moved} then ${endingStep(sql`sp.started_on`)} end, (${cohortMemberships.endedAt} at time zone 'Asia/Makassar')::date)::text end`,
    })
    .from(cohortMemberships)
    .innerJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .where(inArray(cohortMemberships.studentProfileId, upToViewed.map((e) => e.id)))
    .orderBy(desc(cohortMemberships.startedAt))
  const kelas = memberships.map((m) => ({ ...m, level: levelOf.get(m.profileId)!, startedAt: m.startedAt?.toISOString() ?? null }))

  const records = await db
    .select({ id: magang.id, endedAs: magang.endedAs, endedOn: magang.endedOn, supervisor: { id: users.id, name: users.name } })
    .from(magang)
    .innerJoin(users, eq(users.id, magang.supervisorId))
    .where(eq(magang.studentProfileId, id))
    .orderBy(desc(magang.createdAt))
  const places = records.length
    ? await db
      .select({ id: magangPlaces.id, magangId: magangPlaces.magangId, partner: { id: partners.id, name: partners.name }, startedOn: magangPlaces.startedOn, movedByName: users.name })
      .from(magangPlaces)
      .innerJoin(partners, eq(partners.id, magangPlaces.partnerId))
      .leftJoin(users, eq(users.id, magangPlaces.movedById))
      .where(inArray(magangPlaces.magangId, records.map((m) => m.id)))
      .orderBy(sql`${magangPlaces.startedOn} asc nulls first`)
    : []
  const withPlaces = records.map(({ id, endedAs, endedOn, supervisor }) => {
    const own = places.filter((p) => p.magangId === id)
    // Every magang starts with a place
    return { id, endedAs, startedOn: firstRow(own, 'magang place').startedOn, endedOn, supervisor, places: own.map((p, i) => ({ id: p.id, partner: p.partner, from: p.startedOn, to: own[i + 1]?.startedOn ?? endedOn, movedBy: p.movedByName ? { name: p.movedByName } : null })) }
  })

  // A period and the audit row of the step that made it are written in one transaction, so they share its now()
  const periods = await db
    .select({
      id: statusPeriods.id, seq: statusPeriods.seq, status: statusPeriods.status, startedOn: statusPeriods.startedOn, reason: statusPeriods.reason, magangId: statusPeriods.magangId,
      // Written out: drizzle leaves the column names of a one-table select unqualified
      by: sql<string | null>`(select u.name from audit_logs a join users u on u.id = a.actor_id where a.created_at = status_periods.created_at order by a.id limit 1)`,
    })
    .from(statusPeriods)
    .where(eq(statusPeriods.studentProfileId, id))
    .orderBy(desc(statusPeriods.seq))
  // Newest first: the current period leads
  const [current] = periods

  return {
    programs: chain.map(({ previousProfileId: _, ...p }) => p),
    classes,
    kelas,
    magang: withPlaces,
    magangUndo: await undoStepOf(db, id),
    periods: current ? periods.map((period, i) => {
      const { seq: _, magangId: __, ...p } = period
      return { ...p, editable: !fixRefusal(period, periods[i + 1], current) }
    }) : [],
  }
}
