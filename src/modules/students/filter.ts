import { and, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { many } from '../../lib/fields.ts'
import { LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { WISUDA_STATUSES, wisudaStatusSql } from '../graduation/status.ts'
import { latestMagang } from '../magang/schema.ts'
import { MagangState, magangStateSql } from '../magang/state.ts'
import { alumniStatusEnum, currentPeriods, genderEnum, studentProfiles, studentStatusEnum, students } from './schema.ts'

const IntakeYear = z.string().regex(/^\d{4}$/)
const Level = z.enum(LEVELS)
const Status = z.enum(studentStatusEnum.enumValues)
export const PAYMENTS = ['lunas', 'belum', 'belum_diisi'] as const
const Payment = z.enum(PAYMENTS)
const Wisuda = z.enum(WISUDA_STATUSES)
const Alumni = z.enum(alumniStatusEnum.enumValues)
const Gender = z.enum(genderEnum.enumValues)
const Origin = z.enum(['baru', 'lanjut'])
// A dosen's id, or 'none' for students without a pembimbing
export const NO_SUPERVISOR = 'none'
const Supervisor = z.union([z.uuid(), z.literal(NO_SUPERVISOR)])

export const StudentFilter = z.object({
  search: z.string().max(200).optional(),
  intakeYear: z.array(IntakeYear).optional(),
  level: z.array(Level).optional(),
  jurusan: z.array(z.string().max(20)).optional(),
  status: z.array(Status).optional(),
  payment: z.array(Payment).optional(),
  gender: z.array(Gender).optional(),
  supervisor: z.array(Supervisor).optional(),
  wisuda: z.array(Wisuda).optional(),
  alumni: z.array(Alumni).optional(),
  origin: z.array(Origin).optional(),
  // The Magang lists; Cuti, Keluar, Lulus and Naik program entries are in none
  magang: z.array(MagangState).optional(),
}).openapi('StudentFilter')
export type StudentFilter = z.infer<typeof StudentFilter>


export const StudentFilterQuery = z.object({
  search: z.string().max(200).optional(),
  intakeYear: many(IntakeYear),
  level: many(Level),
  jurusan: many(z.string().max(20)),
  status: many(Status),
  payment: many(Payment),
  gender: many(Gender),
  supervisor: many(Supervisor),
  wisuda: many(Wisuda),
  alumni: many(Alumni),
  origin: many(Origin),
  magang: many(MagangState),
})

export type FacetKey = 'intakeYear' | 'level' | 'jurusan' | 'status' | 'payment' | 'gender' | 'supervisor' | 'wisuda' | 'alumni' | 'origin' | 'magang'

// Every query that uses these joins students (on students.id = student_profiles.student_id), users (on users.id = students.user_id),
// jurusan, currentPeriods (the status), graduation_candidates, and left-joins latestMagang (on its student_profile_id), where
// Tempat OJT and pembimbing live
export const paymentOf = sql<string>`case when ${students.totalFee} is null then 'belum_diisi' when ${students.outstandingBalance} <= 0 then 'lunas' else 'belum' end`

// The student went on to a later program from this entry (Lanjut program)
export const hasLaterEntry = sql<boolean>`exists (select 1 from student_profiles n where n.previous_profile_id = ${studentProfiles.id})`
// Lanjut: continued inside the system (previous entry) or came from a program before it
export const originOf = sql<string>`case when ${studentProfiles.previousProfileId} is not null or ${studentProfiles.cameFromLevel} is not null then 'lanjut' else 'baru' end`

/** Search and facets are ANDed, a facet's options ORed. `except` leaves one facet out, for its own counts. */
export function studentWhere(f: StudentFilter, except?: FacetKey): SQL | undefined {
  const term = f.search?.trim() ? `%${f.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const pick = <K extends FacetKey>(key: K) => (key === except || !f[key]?.length ? undefined : f[key])
  const intakeYear = pick('intakeYear')
  const level = pick('level')
  const jur = pick('jurusan')
  const status = pick('status')
  const payment = pick('payment')
  const gender = pick('gender')
  const supervisor = pick('supervisor')
  const wisuda = pick('wisuda')
  const alumni = pick('alumni')
  const origin = pick('origin')
  const magang = pick('magang')
  return and(
    term ? or(ilike(users.name, term), ilike(students.nim, term)) : undefined,
    intakeYear ? inArray(studentProfiles.intakeYear, intakeYear.map(Number)) : undefined,
    level ? inArray(studentProfiles.level, level) : undefined,
    jur ? inArray(jurusan.code, jur) : undefined,
    status ? inArray(currentPeriods.status, status) : undefined,
    // Naik program rows are history: hidden unless the status filter asks for them
    !status && except !== 'status' ? ne(currentPeriods.status, 'naik_program') : undefined,
    payment ? inArray(paymentOf, payment) : undefined,
    gender ? inArray(students.gender, gender) : undefined,
    supervisor ? supervisedBy(supervisor) : undefined,
    wisuda ? inArray(wisudaStatusSql, wisuda) : undefined,
    alumni ? inArray(studentProfiles.alumniStatus, alumni) : undefined,
    origin ? inArray(originOf, origin) : undefined,
    magang ? inArray(magangStateSql, magang) : undefined,
  )
}

function supervisedBy(values: string[]): SQL | undefined {
  const ids = values.filter((v) => v !== NO_SUPERVISOR)
  return or(ids.length ? inArray(latestMagang.supervisorId, ids) : undefined, values.includes(NO_SUPERVISOR) ? isNull(latestMagang.supervisorId) : undefined)
}
