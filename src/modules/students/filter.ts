import { and, eq, exists, ilike, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db/client.ts'
import { many } from '../../lib/fields.ts'
import { INTAKE_WAVES, LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { WISUDA_WORDS, wisudaStatus } from '../graduation/words.ts'
import { latestMagang } from '../magang/schema.ts'
import { MagangState, NilaiState, magangStateSql, nilaiStateSql } from '../magang/state.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { courseFitsChain, earlierEntries, heldRow } from './classes.ts'
import { alumniStatusEnum, cohortMemberships, currentPeriods, genderEnum, studentProfiles, studentStatusEnum, students } from './schema.ts'

const IntakeYear = z.string().regex(/^\d{4}$/)
const Level = z.enum(LEVELS)
const Status = z.enum(studentStatusEnum.enumValues)
export const PAYMENTS = ['lunas', 'belum', 'belum_diisi'] as const
const Payment = z.enum(PAYMENTS)
const Wisuda = z.enum(WISUDA_WORDS)
const Alumni = z.enum(alumniStatusEnum.enumValues)
const Gender = z.enum(genderEnum.enumValues)
const Origin = z.enum(['baru', 'lanjut'])
// Akun login, read from the account: no usable password yet; a temporary one not yet changed (past the login's 7 days:
// kedaluwarsa); or the student's own
export const LOGIN_STATES = ['belum_aktif', 'menunggu', 'kedaluwarsa', 'aktif'] as const
type LoginState = (typeof LOGIN_STATES)[number]
const Login = z.enum(LOGIN_STATES)
// A dosen's id, or 'none' for students with no running magang
export const NO_SUPERVISOR = 'none'
const Supervisor = z.union([z.uuid(), z.literal(NO_SUPERVISOR)])
// Kelas: a kelas id, or 'none' for an entry with no open kelas (Tambah mahasiswa on the kelas page lists those first)
export const NO_KELAS = 'none'
const KelasValue = z.union([z.uuid(), z.literal(NO_KELAS)])

// More values than any screen offers, and far under Postgres's 65,534 bound values for all the lists together
// (security review 2026-12-17)
const MAX_VALUES = 500

export const StudentFilter = z.object({
  search: z.string().max(200).optional(),
  intakeYear: z.array(IntakeYear).max(MAX_VALUES).optional(),
  intakeWave: z.array(z.enum(INTAKE_WAVES)).max(MAX_VALUES).optional(),
  level: z.array(Level).max(MAX_VALUES).optional(),
  jurusan: z.array(z.string().max(20)).max(MAX_VALUES).optional(),
  status: z.array(Status).max(MAX_VALUES).optional(),
  payment: z.array(Payment).max(MAX_VALUES).optional(),
  gender: z.array(Gender).max(MAX_VALUES).optional(),
  supervisor: z.array(Supervisor).max(MAX_VALUES).optional(),
  wisuda: z.array(Wisuda).max(MAX_VALUES).optional(),
  alumni: z.array(Alumni).max(MAX_VALUES).optional(),
  origin: z.array(Origin).max(MAX_VALUES).optional(),
  login: z.array(Login).max(MAX_VALUES).optional(),
  // The Magang lists; Cuti, Keluar, Lulus and Naik program entries are in none
  magang: z.array(MagangState).max(MAX_VALUES).optional(),
  // The nilai Luluskan reads of a student back from magang (state.ts nilaiStateSql): one missing, one failed, or all passed
  nilai: z.array(NilaiState).max(MAX_VALUES).optional(),
  // Tempat magang: the running magang's current place, or the latest magang's for a student back from it
  partner: z.array(z.uuid()).max(MAX_VALUES).optional(),
  // Kelas: the open kelas's id, or 'none' for no kelas
  kelas: z.array(KelasValue).max(MAX_VALUES).optional(),
  angkatan: z.array(z.number().int()).max(MAX_VALUES).optional(),
  // A running magang whose Mulai is more than 6 months ago, or unknown: it may be as long, so staff check it (ruling R8)
  lama6: z.boolean().optional(),
  // Leaves out a student who already sits in this kelas kuliah: a held row of the entry, or of an earlier entry it continued
  // from (its seat there, students/classes.ts earlierEntries). Tambah mahasiswa's list.
  notInOffering: z.uuid().optional(),
}).openapi('StudentFilter')
export type StudentFilter = z.infer<typeof StudentFilter>


export const StudentFilterQuery = z.object({
  search: z.string().max(200).optional(),
  intakeYear: many(IntakeYear),
  intakeWave: many(z.enum(INTAKE_WAVES)),
  level: many(Level),
  jurusan: many(z.string().max(20)),
  status: many(Status),
  payment: many(Payment),
  gender: many(Gender),
  supervisor: many(Supervisor),
  wisuda: many(Wisuda),
  alumni: many(Alumni),
  origin: many(Origin),
  login: many(Login),
  magang: many(MagangState),
  nilai: many(NilaiState),
  partner: many(z.uuid()),
  kelas: many(KelasValue),
  // A string in the query like Tahun masuk (z.coerce.number() would show in the OpenAPI as integer or null)
  angkatan: many(z.string().regex(/^\d{1,3}$/).transform(Number)),
  lama6: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  notInOffering: z.uuid().optional(),
})

export type FacetKey = 'intakeYear' | 'intakeWave' | 'level' | 'jurusan' | 'status' | 'payment' | 'gender' | 'supervisor' | 'wisuda' | 'alumni' | 'origin' | 'login' | 'magang' | 'nilai' | 'partner' | 'kelas' | 'angkatan'

// Every query that uses these joins students (on students.id = student_profiles.student_id), users (on users.id = students.user_id),
// jurusan, currentPeriods (the status), and left-joins wisudaStatus (the wisuda word) and latestMagang (each on its
// student_profile_id), where Tempat magang and dosen pembimbing live
// With no Total bayar at kasir, an entry ticked Lunas, dikonfirmasi keuangan is lunas (SAK-111, graduation/words.ts tuitionLunas)
export const paymentOf = sql<string>`case when ${students.totalFee} is null then case when ${studentProfiles.lunasConfirmedAt} is not null then 'lunas' else 'belum_diisi' end when ${students.outstandingBalance} <= 0 then 'lunas' else 'belum' end`

// The 7 days match the login's TEMPORARY_PASSWORD_EXPIRED (auth/service.ts). '!unusable' is UNUSABLE_PASSWORD_HASH inline,
// so the facet's GROUP BY on this expression works (a bound parameter would differ between SELECT and GROUP BY)
export const loginStateOf = sql<LoginState>`case when ${users.passwordHash} = '!unusable' then 'belum_aktif'
  when not ${users.mustChangePassword} then 'aktif'
  when ${users.passwordSetAt} < now() - interval '7 days' then 'kedaluwarsa' else 'menunggu' end`

// The student went on to a later program from this entry (Lanjut program)
export const hasLaterEntry = sql<boolean>`exists (select 1 from student_profiles n where n.previous_profile_id = ${studentProfiles.id})`
// Lanjut: continued inside the system (previous entry) or came from a program before it
export const originOf = sql<string>`case when ${studentProfiles.previousProfileId} is not null or ${studentProfiles.cameFromLevel} is not null then 'lanjut' else 'baru' end`

const kelasOf = alias(cohortMemberships, 'kelas_of')
// The open kelas of the entry, for the Kelas facet's groups (list.ts); a subquery, as the filter's is (the facet's query
// joins no memberships)
export const openKelas = sql<string>`(select ${cohortMemberships.cohortId}::text from ${cohortMemberships} where ${cohortMemberships.studentProfileId} = ${studentProfiles.id} and ${cohortMemberships.endedAt} is null)`
// The latest magang is running (Training)
export const runningMagang = and(isNotNull(latestMagang.magangId), isNull(latestMagang.endedAs))
// A running magang past 6 months, or whose Mulai nobody knows: the Magang list's lama6 and the Pimpinan overview
export const longMagang = and(runningMagang, or(isNull(latestMagang.startedOn), sql`${latestMagang.startedOn} < (now() at time zone 'Asia/Makassar')::date - interval '6 months'`))
// The running magang's dosen, or 'none' (NO_SUPERVISOR) with no running magang: the supervisor filter and its facet
// (list.ts) count the same set (M-28, S-8). The literal is inline, so a GROUP BY on it works.
export const runningSupervisor = sql<string>`case when ${latestMagang.magangId} is not null and ${latestMagang.endedAs} is null then ${latestMagang.supervisorId}::text else 'none' end`

/** Search and facets are ANDed, a facet's options ORed. `except` leaves one facet out, for its own counts. */
export function studentWhere(f: StudentFilter, except?: FacetKey): SQL | undefined {
  const term = f.search?.trim() ? `%${f.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const pick = <K extends FacetKey>(key: K) => (key === except || !f[key]?.length ? undefined : f[key])
  const intakeYear = pick('intakeYear')
  const intakeWave = pick('intakeWave')
  const level = pick('level')
  const jur = pick('jurusan')
  const status = pick('status')
  const payment = pick('payment')
  const gender = pick('gender')
  const supervisor = pick('supervisor')
  const wisuda = pick('wisuda')
  const alumni = pick('alumni')
  const origin = pick('origin')
  const login = pick('login')
  const magang = pick('magang')
  const nilai = pick('nilai')
  const partner = pick('partner')
  const kelas = pick('kelas')
  const angkatan = pick('angkatan')
  return and(
    partner ? inArray(latestMagang.partnerId, partner) : undefined,
    // A subquery: not every query that filters joins the kelas memberships
    kelas ? or(
      kelas.some((k) => k !== NO_KELAS) ? exists(db.select({ x: sql`1` }).from(kelasOf).where(and(eq(kelasOf.studentProfileId, studentProfiles.id), isNull(kelasOf.endedAt), inArray(kelasOf.cohortId, kelas.filter((k) => k !== NO_KELAS))))) : undefined,
      kelas.includes(NO_KELAS) ? notExists(db.select({ x: sql`1` }).from(kelasOf).where(and(eq(kelasOf.studentProfileId, studentProfiles.id), isNull(kelasOf.endedAt)))) : undefined,
    ) : undefined,
    angkatan ? inArray(studentProfiles.angkatan, angkatan) : undefined,
    f.lama6 ? longMagang : undefined,
    f.notInOffering ? notExists(db.select({ x: sql`1` }).from(enrollments).where(and(eq(enrollments.offeringId, f.notInOffering), heldRow,
      or(eq(enrollments.studentProfileId, studentProfiles.id), inArray(enrollments.studentProfileId, earlierEntries(studentProfiles.id)))))) : undefined,
    // Only who Tambah mahasiswa would take (offerings/service.ts enrollStudent): not holding the course in another class that
    // term (COURSE_ALREADY_TAKEN), and the course fits their programs (COURSE_NOT_IN_KURIKULUM; audit 2026-12-09)
    f.notInOffering ? sql`not exists (select 1 from ${enrollments} e join ${classOfferings} o on o.id = ${f.notInOffering}
      where e.student_profile_id = ${studentProfiles.id} and e.term_id = o.term_id and e.course_id = o.course_id and e.offering_id <> o.id
      and (e.left_reason is null or e.left_reason = 'status'))` : undefined,
    f.notInOffering ? courseFitsChain(studentProfiles.id, sql`(select o.course_id from ${classOfferings} o where o.id = ${f.notInOffering})`) : undefined,
    term ? or(ilike(users.name, term), ilike(students.nim, term)) : undefined,
    intakeYear ? inArray(studentProfiles.intakeYear, intakeYear.map(Number)) : undefined,
    intakeWave ? inArray(studentProfiles.intakeWave, intakeWave) : undefined,
    level ? inArray(studentProfiles.level, level) : undefined,
    jur ? inArray(jurusan.code, jur) : undefined,
    status ? inArray(currentPeriods.status, status) : undefined,
    // Naik program rows are history: hidden unless the status filter asks for them
    !status && except !== 'status' ? ne(currentPeriods.status, 'naik_program') : undefined,
    payment ? inArray(paymentOf, payment) : undefined,
    gender ? inArray(students.gender, gender) : undefined,
    supervisor ? inArray(runningSupervisor, supervisor) : undefined,
    wisuda ? inArray(wisudaStatus.word, wisuda) : undefined,
    alumni ? inArray(studentProfiles.alumniStatus, alumni) : undefined,
    origin ? inArray(originOf, origin) : undefined,
    login ? inArray(loginStateOf, login) : undefined,
    magang ? inArray(magangStateSql, magang) : undefined,
    nilai ? inArray(nilaiStateSql, nilai) : undefined,
  )
}

