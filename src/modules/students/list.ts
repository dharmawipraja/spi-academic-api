import { asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { FacetCount } from '../../lib/pagination.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { witaDate } from '../../lib/time.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { graduationCandidates } from '../graduation/schema.ts'
import { WISUDA_STATUSES, WISUDA_STATUS_LABELS, wisudaStatusSql } from '../graduation/status.ts'
import { latestMagang } from '../magang/schema.ts'
import { MAGANG_STATES, magangStateSql } from '../magang/state.ts'
import { partners } from '../partners/schema.ts'
import { NO_SUPERVISOR, PAYMENTS, originOf, paymentOf, studentWhere } from './filter.ts'
import type { FacetKey, StudentFilter } from './filter.ts'
import { ALUMNI_STATUS_LABELS, GENDER_LABELS, STUDENT_STATUS_LABELS, alumniStatusEnum, currentPeriods, genderEnum, studentProfiles, studentStatusEnum, students } from './schema.ts'
import { StudentSummary, selectSummaries, summaries, supervisorUser } from './service.ts'

export const StudentSort = z.enum(['nim', 'name', 'gender', 'intakeYear', 'angkatan', 'level', 'jurusan', 'status', 'ojtPartner', 'supervisor', 'balance', 'balanceUpdatedAt', 'magangStartedOn', 'magangEndedOn'])
export type StudentSort = z.infer<typeof StudentSort>
export const SortDir = z.enum(['asc', 'desc'])

const facetKeys = ['intakeYear', 'level', 'jurusan', 'status', 'payment', 'gender', 'supervisor', 'wisuda', 'alumni', 'origin', 'magang'] as const satisfies readonly FacetKey[]
export const StudentPage = z.object({
  items: z.array(StudentSummary),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  totals: z.object({ lunas: z.number().int(), belumLunas: z.number().int(), belumDiisi: z.number().int(), outstanding: z.number().int() }),
  facets: z.object(Object.fromEntries(facetKeys.map((k) => [k, z.array(FacetCount)])) as Record<FacetKey, z.ZodArray<typeof FacetCount>>),
}).openapi('StudentPage')
export type StudentPage = z.infer<typeof StudentPage>

type Sorting = { sort?: StudentSort; dir?: 'asc' | 'desc' }

const SORT_COLUMNS = {
  nim: [students.nim],
  name: [users.name],
  gender: [students.gender],
  intakeYear: [studentProfiles.intakeYear],
  angkatan: [studentProfiles.angkatan],
  level: [studentProfiles.level],
  jurusan: [jurusan.code],
  status: [currentPeriods.status],
  ojtPartner: [partners.name],
  supervisor: [supervisorUser.name],
  balance: [students.outstandingBalance],
  balanceUpdatedAt: [students.balanceUpdatedAt],
  // The latest magang's Mulai and Selesai
  magangStartedOn: [latestMagang.startedOn],
  magangEndedOn: [latestMagang.endedOn],
}

// Often empty, so the filled rows lead in both directions
const EMPTY_LAST: readonly StudentSort[] = ['angkatan', 'ojtPartner', 'supervisor', 'magangStartedOn', 'magangEndedOn']

const orderBy = ({ sort = 'nim', dir = 'asc' }: Sorting) => [
  ...SORT_COLUMNS[sort].map((c) =>
    dir === 'desc' ? sql`${c} desc nulls last` : EMPTY_LAST.includes(sort) ? sql`${c} asc nulls last` : sql`${c} asc nulls first`),
  asc(students.nim),
  // Two programs of one person share a NIM, so the id settles their order between pages
  asc(studentProfiles.id),
]

// One grouped query over every student: the group set is what exists, the count is what matches the other filters
async function facetCounts(f: StudentFilter, key: FacetKey, expr: ReturnType<typeof sql<string>>): Promise<Map<string, number>> {
  const rows = await db
    .select({ value: expr, count: sql<number>`count(*) filter (where ${studentWhere(f, key) ?? sql`true`})`.mapWith(Number) })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .groupBy(expr)
  return new Map(rows.map((r) => [r.value, r.count]))
}

const withZeros = (options: readonly string[], found: Map<string, number>) => options.map((value) => ({ value, count: found.get(value) ?? 0 }))

// Belum ada first, then every dosen who supervises at least one student, by name
async function supervisorFacet(f: StudentFilter): Promise<StudentPage['facets']['supervisor']> {
  // Students without a pembimbing group under 'none' (NO_SUPERVISOR), written inline: a bound value would break the GROUP BY
  const found = await facetCounts(f, 'supervisor', sql<string>`coalesce(${latestMagang.supervisorId}::text, 'none')`)
  const none = found.has(NO_SUPERVISOR) ? [{ value: NO_SUPERVISOR, label: 'Belum ada', count: found.get(NO_SUPERVISOR)! }] : []
  const ids = [...found.keys()].filter((k) => k !== NO_SUPERVISOR)
  if (!ids.length) return none
  const dosen = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)).orderBy(asc(users.name), asc(users.id))
  return [...none, ...dosen.map((d) => ({ value: d.id, label: d.name, count: found.get(d.id) ?? 0 }))]
}

async function facets(f: StudentFilter): Promise<StudentPage['facets']> {
  const [intakeYear, level, byJurusan, status, payment, gender, supervisor, wisuda, alumni, origin, magang, allJurusan] = await Promise.all([
    facetCounts(f, 'intakeYear', sql<string>`${studentProfiles.intakeYear}::text`),
    facetCounts(f, 'level', sql<string>`${studentProfiles.level}::text`),
    facetCounts(f, 'jurusan', sql<string>`${jurusan.code}`),
    facetCounts(f, 'status', sql<string>`${currentPeriods.status}::text`),
    facetCounts(f, 'payment', paymentOf),
    facetCounts(f, 'gender', sql<string>`${students.gender}::text`),
    supervisorFacet(f),
    facetCounts(f, 'wisuda', wisudaStatusSql),
    facetCounts(f, 'alumni', sql<string>`${studentProfiles.alumniStatus}::text`),
    facetCounts(f, 'origin', originOf),
    // Its null group (no list) is left out by withZeros, as wisuda's is
    facetCounts(f, 'magang', magangStateSql as SQL<string>),
    db.select({ code: jurusan.code }).from(jurusan).orderBy(asc(jurusan.code)),
  ])
  return {
    // Newest first
    intakeYear: withZeros([...intakeYear.keys()].sort().reverse(), intakeYear),
    level: withZeros(LEVELS, level),
    jurusan: withZeros(allJurusan.map((j) => j.code), byJurusan),
    status: withZeros(studentStatusEnum.enumValues, status),
    payment: withZeros(PAYMENTS, payment),
    gender: withZeros(genderEnum.enumValues, gender),
    supervisor,
    wisuda: withZeros(WISUDA_STATUSES, wisuda),
    alumni: withZeros(alumniStatusEnum.enumValues, alumni),
    origin: withZeros(['baru', 'lanjut'], origin),
    magang: withZeros(MAGANG_STATES, magang),
  }
}

export async function listStudents(q: StudentFilter & Sorting & { page: number; pageSize: number }): Promise<StudentPage> {
  const where = studentWhere(q)
  const [[t], [{ n: total }], rows, facet] = await Promise.all([
    // One row per distinct student among the matching rows: payment is one account per student
    db
      .select({
        lunas: sql<number>`count(*) filter (where m.outstanding_balance <= 0)`.mapWith(Number),
        belumLunas: sql<number>`count(*) filter (where m.outstanding_balance > 0)`.mapWith(Number),
        belumDiisi: sql<number>`count(*) filter (where m.total_fee is null)`.mapWith(Number),
        outstanding: sql<number>`coalesce(sum(greatest(m.outstanding_balance, 0)), 0)`.mapWith(Number),
      })
      .from(
        db
          .selectDistinctOn([students.id], { totalFee: students.totalFee, outstandingBalance: students.outstandingBalance })
          .from(studentProfiles)
          .innerJoin(students, eq(students.id, studentProfiles.studentId))
          .innerJoin(users, eq(users.id, students.userId))
          .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
          .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
          .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
          .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
          // Totals skip the payment filter, as its facet does, so the web's Lunas / Belum lunas tiles keep their numbers when one is picked
          .where(studentWhere(q, 'payment'))
          .as('m'),
      ),
    db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(studentProfiles)
      .innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
      .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
      .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
      .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
      .where(where),
    selectSummaries().where(where).orderBy(...orderBy(q)).limit(q.pageSize).offset((q.page - 1) * q.pageSize),
    facets(q),
  ])
  return { items: await summaries(rows), page: q.page, pageSize: q.pageSize, total, totals: t, facets: facet }
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'nik', header: 'NIK', example: '', text: true },
  { key: 'name', header: 'Nama', example: '' },
  { key: 'gender', header: 'Gender', example: '' },
  { key: 'intakeYear', header: 'Tahun masuk', example: '' },
  { key: 'angkatan', header: 'Angkatan', example: '' },
  { key: 'level', header: 'Program', example: '' },
  { key: 'origin', header: 'Asal', example: '' },
  { key: 'jurusan', header: 'Jurusan', example: '' },
  { key: 'status', header: 'Status perkuliahan', example: '' },
  { key: 'statusSince', header: 'Sejak', example: '' },
  { key: 'wisuda', header: 'Status wisuda', example: '' },
  { key: 'round', header: 'Gelombang', example: '' },
  { key: 'alumni', header: 'Status alumni', example: '' },
  { key: 'workplace', header: 'Tempat kerja', example: '' },
  { key: 'alumniSince', header: 'Alumni sejak', example: '' },
  { key: 'totalFee', header: 'Total bayar', example: '' },
  { key: 'paidAmount', header: 'Sudah dibayar', example: '' },
  { key: 'balance', header: 'Sisa bayar', example: '' },
  { key: 'updated', header: 'Diperbarui', example: '' },
  { key: 'email', header: 'Email', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
  { key: 'cohort', header: 'Kelas', example: '' },
  { key: 'ojtPartner', header: 'Tempat OJT', example: '' },
  { key: 'supervisor', header: 'Dosen pembimbing', example: '' },
  { key: 'magangStart', header: 'Mulai magang', example: '' },
  { key: 'magangEnd', header: 'Selesai magang', example: '' },
]

function originText({ kind, fromLevel, fromStatus }: StudentSummary['origin']) {
  if (kind === 'baru') return 'Baru'
  return `Lanjut dari ${fromLevel?.toUpperCase()} (${fromStatus ? STUDENT_STATUS_LABELS[fromStatus] : 'sebelum sistem'})`
}

export async function exportStudents(q: StudentFilter & Sorting, actor: Actor): Promise<Uint8Array> {
  const rows = await summaries(await selectSummaries().where(studentWhere(q)).orderBy(...orderBy(q)))
  // The file leaves with NIK, phone and payments in it, so who took it and how much is kept
  const { sort: _sort, dir: _dir, ...filter } = q
  await recordAudit({ actorId: actor.id, action: 'student.exported', entityType: 'student', after: { count: rows.length, filter }, ip: actor.ip })
  return writeSheet(EXPORT_COLUMNS, rows.map((s) => ({
    nim: s.nim,
    nik: s.nik ?? '',
    name: s.name,
    gender: GENDER_LABELS[s.gender],
    intakeYear: s.intakeYear,
    angkatan: s.angkatan ?? '',
    level: s.level.toUpperCase(),
    origin: originText(s.origin),
    jurusan: s.jurusan.code,
    status: STUDENT_STATUS_LABELS[s.status],
    statusSince: s.statusSince ?? '',
    wisuda: s.graduation ? WISUDA_STATUS_LABELS[s.graduation.wisudaStatus] : '',
    round: s.graduation?.roundName ?? '',
    alumni: s.alumni ? ALUMNI_STATUS_LABELS[s.alumni.status] : '',
    workplace: s.alumni?.workplace ?? '',
    alumniSince: s.alumni?.since ?? '',
    totalFee: s.totalFee ?? '',
    paidAmount: s.paidAmount ?? '',
    balance: s.outstandingBalance ?? '',
    updated: s.balanceUpdatedAt ? witaDate(new Date(s.balanceUpdatedAt)) : '',
    email: s.email ?? '',
    phone: s.phone ?? '',
    cohort: s.cohort?.name ?? '',
    ojtPartner: s.ojtPartner?.name ?? '',
    supervisor: s.supervisor?.name ?? '',
    magangStart: s.magang.startedOn ?? '',
    magangEnd: s.magang.endedOn ?? '',
  })))
}
