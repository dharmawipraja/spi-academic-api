import { asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { FacetCount } from '../../lib/pagination.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { witaDate } from '../../lib/time.ts'
import { LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { NO_SUPERVISOR, PAYMENTS, angkatanOf, paymentOf, studentWhere } from './filter.ts'
import type { FacetKey, StudentFilter } from './filter.ts'
import { GENDER_LABELS, STUDENT_STATUS_LABELS, TERM_LABELS, genderEnum, studentProfiles, studentStatusEnum } from './schema.ts'
import { StudentSummary, selectSummaries, supervisorUser, view } from './service.ts'

export const StudentSort = z.enum(['nim', 'name', 'gender', 'angkatan', 'level', 'jurusan', 'status', 'ojtPlace', 'supervisor', 'balance', 'balanceUpdatedAt'])
export type StudentSort = z.infer<typeof StudentSort>
export const SortDir = z.enum(['asc', 'desc'])

const facetKeys = ['angkatan', 'level', 'jurusan', 'status', 'payment', 'gender', 'supervisor'] as const satisfies readonly FacetKey[]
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

// Genap before Ganjil inside a year, so a descending sort lists the newer intake first
const termRank = sql`case ${studentProfiles.intakeTerm} when 'genap' then 0 else 1 end`
const SORT_COLUMNS = {
  nim: [studentProfiles.nim],
  name: [users.name],
  gender: [studentProfiles.gender],
  angkatan: [studentProfiles.intakeYear, termRank],
  level: [studentProfiles.level],
  jurusan: [jurusan.code],
  status: [studentProfiles.status],
  ojtPlace: [studentProfiles.ojtPlace],
  supervisor: [supervisorUser.name],
  balance: [studentProfiles.outstandingBalance],
  balanceUpdatedAt: [studentProfiles.balanceUpdatedAt],
}

// Most students have neither, so the filled rows lead in both directions
const EMPTY_LAST: readonly StudentSort[] = ['ojtPlace', 'supervisor']

const orderBy = ({ sort = 'nim', dir = 'asc' }: Sorting) => [
  ...SORT_COLUMNS[sort].map((c) =>
    dir === 'desc' ? sql`${c} desc nulls last` : EMPTY_LAST.includes(sort) ? sql`${c} asc nulls last` : sql`${c} asc nulls first`),
  asc(studentProfiles.nim),
]

// One grouped query over every student: the group set is what exists, the count is what matches the other filters
async function facetCounts(f: StudentFilter, key: FacetKey, expr: ReturnType<typeof sql<string>>): Promise<Map<string, number>> {
  const rows = await db
    .select({ value: expr, count: sql<number>`count(*) filter (where ${studentWhere(f, key) ?? sql`true`})`.mapWith(Number) })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .groupBy(expr)
  return new Map(rows.map((r) => [r.value, r.count]))
}

const withZeros = (options: readonly string[], found: Map<string, number>) => options.map((value) => ({ value, count: found.get(value) ?? 0 }))

// Belum ada first, then every dosen who supervises at least one student, by name
async function supervisorFacet(f: StudentFilter): Promise<StudentPage['facets']['supervisor']> {
  // Students without a pembimbing group under 'none' (NO_SUPERVISOR), written inline: a bound value would break the GROUP BY
  const found = await facetCounts(f, 'supervisor', sql<string>`coalesce(${studentProfiles.supervisorId}::text, 'none')`)
  const none = found.has(NO_SUPERVISOR) ? [{ value: NO_SUPERVISOR, label: 'Belum ada', count: found.get(NO_SUPERVISOR)! }] : []
  const ids = [...found.keys()].filter((k) => k !== NO_SUPERVISOR)
  if (!ids.length) return none
  const dosen = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)).orderBy(asc(users.name), asc(users.id))
  return [...none, ...dosen.map((d) => ({ value: d.id, label: d.name, count: found.get(d.id) ?? 0 }))]
}

async function facets(f: StudentFilter): Promise<StudentPage['facets']> {
  const [angkatan, level, byJurusan, status, payment, gender, supervisor, allJurusan] = await Promise.all([
    facetCounts(f, 'angkatan', angkatanOf),
    facetCounts(f, 'level', sql<string>`${studentProfiles.level}::text`),
    facetCounts(f, 'jurusan', sql<string>`${jurusan.code}`),
    facetCounts(f, 'status', sql<string>`${studentProfiles.status}::text`),
    facetCounts(f, 'payment', paymentOf),
    facetCounts(f, 'gender', sql<string>`${studentProfiles.gender}::text`),
    supervisorFacet(f),
    db.select({ code: jurusan.code }).from(jurusan).orderBy(asc(jurusan.code)),
  ])
  // Newest first: later year, then Ganjil before Genap (see termRank)
  const angkatanOptions = [...angkatan.keys()].sort((a, b) => b.slice(0, 4).localeCompare(a.slice(0, 4)) || a.localeCompare(b))
  return {
    angkatan: withZeros(angkatanOptions, angkatan),
    level: withZeros(LEVELS, level),
    jurusan: withZeros(allJurusan.map((j) => j.code), byJurusan),
    status: withZeros(studentStatusEnum.enumValues, status),
    payment: withZeros(PAYMENTS, payment),
    gender: withZeros(genderEnum.enumValues, gender),
    supervisor,
  }
}

export async function listStudents(q: StudentFilter & Sorting & { page: number; pageSize: number }): Promise<StudentPage> {
  const where = studentWhere(q)
  const [[t], rows, facet] = await Promise.all([
    db
      .select({
        lunas: sql<number>`count(*) filter (where ${studentProfiles.outstandingBalance} = 0)`.mapWith(Number),
        belumLunas: sql<number>`count(*) filter (where ${studentProfiles.outstandingBalance} > 0)`.mapWith(Number),
        belumDiisi: sql<number>`count(*) filter (where ${studentProfiles.totalFee} is null)`.mapWith(Number),
        outstanding: sql<number>`coalesce(sum(${studentProfiles.outstandingBalance}), 0)`.mapWith(Number),
      })
      .from(studentProfiles)
      .innerJoin(users, eq(users.id, studentProfiles.userId))
      .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
      // Totals skip the payment filter, as its facet does, so the web's Lunas / Belum lunas tiles keep their numbers when one is picked
      .where(studentWhere(q, 'payment')),
    selectSummaries().where(where).orderBy(...orderBy(q)).limit(q.pageSize).offset((q.page - 1) * q.pageSize),
    facets(q),
  ])
  const shown = (v: (typeof PAYMENTS)[number]) => !q.payment?.length || q.payment.includes(v)
  const total = (shown('lunas') ? t.lunas : 0) + (shown('belum') ? t.belumLunas : 0) + (shown('belum_diisi') ? t.belumDiisi : 0)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total, totals: t, facets: facet }
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'name', header: 'Nama', example: '' },
  { key: 'gender', header: 'Gender', example: '' },
  { key: 'angkatan', header: 'Angkatan', example: '' },
  { key: 'level', header: 'Program', example: '' },
  { key: 'jurusan', header: 'Jurusan', example: '' },
  { key: 'status', header: 'Status pendidikan', example: '' },
  { key: 'totalFee', header: 'Total bayar', example: '' },
  { key: 'paidAmount', header: 'Sudah dibayar', example: '' },
  { key: 'balance', header: 'Sisa bayar', example: '' },
  { key: 'updated', header: 'Diperbarui', example: '' },
  { key: 'email', header: 'Email', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
  { key: 'cohort', header: 'Kelas', example: '' },
  { key: 'ojtPlace', header: 'Tempat OJT', example: '' },
  { key: 'supervisor', header: 'Dosen pembimbing', example: '' },
]

export async function exportStudents(q: StudentFilter & Sorting): Promise<Uint8Array> {
  const rows = (await selectSummaries().where(studentWhere(q)).orderBy(...orderBy(q))).map(view)
  return writeSheet(EXPORT_COLUMNS, rows.map((s) => ({
    nim: s.nim,
    name: s.name,
    gender: GENDER_LABELS[s.gender],
    angkatan: `${s.intakeYear} ${TERM_LABELS[s.intakeTerm]}`,
    level: s.level.toUpperCase(),
    jurusan: s.jurusan.code,
    status: STUDENT_STATUS_LABELS[s.status],
    totalFee: s.totalFee ?? '',
    paidAmount: s.paidAmount ?? '',
    balance: s.outstandingBalance ?? '',
    updated: s.balanceUpdatedAt ? witaDate(new Date(s.balanceUpdatedAt)) : '',
    email: s.email ?? '',
    phone: s.phone ?? '',
    cohort: s.cohort?.name ?? '',
    ojtPlace: s.ojtPlace ?? '',
    supervisor: s.supervisor?.name ?? '',
  })))
}
