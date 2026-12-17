import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { FacetCount } from '../../lib/pagination.ts'
import { createSlots } from '../../lib/slots.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import { serverBusy } from '../../lib/overload.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { dayParts, witaDate } from '../../lib/time.ts'
import { INTAKE_WAVES, INTAKE_WAVE_LABELS, LEVELS, hasTugasAkhir } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { type AuditEntry, recordDownload } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { WISUDA_WORDS, WISUDA_WORD_LABELS, lunasByTick, rupiah, tuitionLunas, wisudaStatus } from '../graduation/words.ts'
import { latestMagang } from '../magang/schema.ts'
import { MAGANG_STATES, NILAI_STATES, magangStateSql, nilaiStateSql } from '../magang/state.ts'
import type { MagangState } from '../magang/state.ts'
import { partners } from '../partners/schema.ts'
import { LOGIN_STATES, NO_KELAS, NO_SUPERVISOR, PAYMENTS, loginStateOf, openKelas, originOf, paymentOf, runningSupervisor, studentWhere } from './filter.ts'
import type { FacetKey, StudentFilter } from './filter.ts'
import { ALUMNI_STATUS_LABELS, GENDER_LABELS, STUDENT_STATUS_LABELS, alumniStatusEnum, currentPeriods, genderEnum, studentProfiles, studentStatusEnum, students } from './schema.ts'
import { StudentSummary, selectSummaries, summaries, supervisorUser } from './summary.ts'
import { firstRow } from '../../lib/rows.ts'

export const StudentSort = z.enum(['nim', 'name', 'gender', 'intakeYear', 'intakeWave', 'angkatan', 'level', 'jurusan', 'status', 'ojtPartner', 'supervisor', 'balance', 'balanceUpdatedAt', 'magangStartedOn', 'magangEndedOn'])
export type StudentSort = z.infer<typeof StudentSort>
export const SortDir = z.enum(['asc', 'desc'])

const facetKeys = ['intakeYear', 'intakeWave', 'level', 'jurusan', 'status', 'payment', 'gender', 'supervisor', 'wisuda', 'alumni', 'origin', 'login', 'magang', 'nilai', 'partner', 'kelas', 'angkatan'] as const satisfies readonly FacetKey[]
export const StudentPage = z.object({
  items: z.array(StudentSummary),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
}).openapi('StudentPage')
export type StudentPage = z.infer<typeof StudentPage>

// The filter counts and the Lunas tiles of a search and filters: they don't change with the page or the sort, so they
// are their own request, and a page turn or a sort reads only the rows and the total
export const StudentFacets = z.object({
  totals: z.object({ lunas: z.number().int(), belumLunas: z.number().int(), belumDiisi: z.number().int(), outstanding: z.number().int() }),
  facets: z.object(Object.fromEntries(facetKeys.map((k) => [k, z.array(FacetCount)])) as Record<FacetKey, z.ZodArray<typeof FacetCount>>),
}).openapi('StudentFacets')
export type StudentFacets = z.infer<typeof StudentFacets>

type Sorting = { sort?: StudentSort; dir?: 'asc' | 'desc' }

const SORT_COLUMNS = {
  nim: [students.nim],
  name: [users.name],
  gender: [students.gender],
  intakeYear: [studentProfiles.intakeYear],
  intakeWave: [studentProfiles.intakeWave],
  angkatan: [studentProfiles.angkatan],
  level: [studentProfiles.level],
  jurusan: [jurusan.code],
  status: [currentPeriods.status],
  ojtPartner: [partners.name],
  supervisor: [supervisorUser.name],
  balance: [students.outstandingBalance],
  balanceUpdatedAt: [students.balanceUpdatedAt],
  // The latest magang's Mulai and end (Kembali or Berhenti)
  magangStartedOn: [latestMagang.startedOn],
  magangEndedOn: [latestMagang.endedOn],
}

// Often empty, so the filled rows lead in both directions. Not Mulai: its "longest first" (ascending) puts an unknown
// Mulai first, so staff check it (spec §5.1)
const EMPTY_LAST: readonly StudentSort[] = ['ojtPartner', 'supervisor', 'magangEndedOn']

const orderBy = ({ sort = 'nim', dir = 'asc' }: Sorting) => [
  ...SORT_COLUMNS[sort].map((c) =>
    dir === 'desc' ? sql`${c} desc nulls last` : EMPTY_LAST.includes(sort) ? sql`${c} asc nulls last` : sql`${c} asc nulls first`),
  asc(students.nim),
  // Two programs of one person share a NIM, so the id settles their order between pages
  asc(studentProfiles.id),
]

// The Magang page's tabs are the magang facet, and a tab keeps only the filters that fit it when clicked (the web's
// searchForList): Dosen pembimbing and lama6 are about a running magang, so they stay on Sedang magang alone; Nilai is
// about a student back from magang, so it stays on Menunggu laporan and Laporan diterima. Each tab counts what it lists
// (SAK-38).
const NILAI_TABS: readonly MagangState[] = ['menunggu_laporan', 'menunggu_lunas']
function magangTabWhere(f: StudentFilter): SQL {
  const { supervisor, lama6, nilai, ...rest } = f
  const on = (g: StudentFilter) => studentWhere(g, 'magang') ?? sql`true`
  return sql`case when ${magangStateSql} = 'sedang' then ${on({ ...rest, supervisor, lama6 })}
    when ${magangStateSql} in (${sql.join(NILAI_TABS.map((t) => sql`${t}`), sql`, `)}) then ${on({ ...rest, nilai })}
    else ${on(rest)} end`
}

// One grouped query over every student: the group set is what exists, the count is what matches the other filters
// `where` replaces the usual match when a facet's values don't all keep the same filters (magangTabWhere)
async function facetCounts(f: StudentFilter, key: FacetKey, expr: ReturnType<typeof sql<string>>, where: SQL | undefined = studentWhere(f, key)): Promise<Map<string, number>> {
  const q = db
    .select({ value: expr, count: sql<number>`count(*) filter (where ${where ?? sql`true`})`.mapWith(Number) })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .$dynamic()
  // The wisuda view is joined only where its word is read: the Wisuda facet, or a wisuda filter in the other counts
  const rows = await (key === 'wisuda' || f.wisuda?.length ? q.leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id)) : q).groupBy(expr)
  return new Map(rows.map((r) => [r.value, r.count]))
}

const withZeros = (options: readonly string[], found: Map<string, number>) => options.map((value) => ({ value, count: found.get(value) ?? 0 }))

// Tidak sedang magang first, then every dosen who supervises a running magang, by name: the same sets the filter reads
async function supervisorFacet(f: StudentFilter): Promise<StudentFacets['facets']['supervisor']> {
  const found = await facetCounts(f, 'supervisor', runningSupervisor)
  const none = found.has(NO_SUPERVISOR) ? [{ value: NO_SUPERVISOR, label: 'Tidak sedang magang', count: found.get(NO_SUPERVISOR)! }] : []
  const ids = [...found.keys()].filter((k) => k !== NO_SUPERVISOR)
  if (!ids.length) return none
  const dosen = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)).orderBy(asc(users.name), asc(users.id))
  return [...none, ...dosen.map((d) => ({ value: d.id, label: d.name, count: found.get(d.id) ?? 0 }))]
}

// Every option that exists, by name, with the label the screen shows. The null group (no magang, no kelas) is left out,
// unless `none` names it: the Kelas facet offers Tanpa kelas, which its filter takes as 'none' (NO_KELAS)
async function namedFacet(f: StudentFilter, key: 'partner' | 'kelas', expr: ReturnType<typeof sql<string>>, names: (ids: string[]) => Promise<{ id: string; name: string }[]>, none?: { value: string; label: string }) {
  const found = await facetCounts(f, key, expr)
  const ids = [...found.keys()].filter((k): k is string => k !== null)
  const named = ids.length ? (await names(ids)).sort((a, b) => a.name.localeCompare(b.name)).map((o) => ({ value: o.id, label: o.name, count: found.get(o.id) ?? 0 })) : []
  // The SQL group of entries with no kelas has a null value; the map's type doesn't say so
  const noneCount = [...found.entries()].find(([k]) => k === null)?.[1]
  const empty = none && noneCount ? [{ ...none, count: noneCount }] : []
  return [...named, ...empty]
}

// The filter counts of one search share this many database connections with every other search's, so a few at once (the
// staff Beranda asked five) leave the rest of the pool to everyone else instead of keeping them waiting (Sentry, 2026-12-12)
export const FACET_CONNECTIONS = 4
// A count still waiting for a slot after this long gives up with 503: under load they used to wait until the 30 s statement
// timeout while the rest of the page was merely slow (load test 2026-12-17)
export const FACET_WAIT_MS = 10_000
export const facetSlots = createSlots(FACET_CONNECTIONS, { maxWaitMs: FACET_WAIT_MS, busy: serverBusy })

async function facets(f: StudentFilter): Promise<StudentFacets['facets']> {
  const [intakeYear, intakeWave, level, byJurusan, status, payment, gender, supervisor, wisuda, alumni, origin, login, magang, nilai, partner, kelas, angkatan, allJurusan] = await Promise.all([
    facetSlots(() => facetCounts(f, 'intakeYear', sql<string>`${studentProfiles.intakeYear}::text`)),
    facetSlots(() => facetCounts(f, 'intakeWave', sql<string>`${studentProfiles.intakeWave}::text`)),
    facetSlots(() => facetCounts(f, 'level', sql<string>`${studentProfiles.level}::text`)),
    facetSlots(() => facetCounts(f, 'jurusan', sql<string>`${jurusan.code}`)),
    facetSlots(() => facetCounts(f, 'status', sql<string>`${currentPeriods.status}::text`)),
    facetSlots(() => facetCounts(f, 'payment', paymentOf)),
    facetSlots(() => facetCounts(f, 'gender', sql<string>`${students.gender}::text`)),
    facetSlots(() => supervisorFacet(f)),
    facetSlots(() => facetCounts(f, 'wisuda', sql<string>`${wisudaStatus.word}`)),
    facetSlots(() => facetCounts(f, 'alumni', sql<string>`${studentProfiles.alumniStatus}::text`)),
    facetSlots(() => facetCounts(f, 'origin', originOf)),
    facetSlots(() => facetCounts(f, 'login', loginStateOf)),
    // Its null group (no list) is left out by withZeros, as wisuda's is
    facetSlots(() => facetCounts(f, 'magang', magangStateSql as SQL<string>, magangTabWhere(f))),
    facetSlots(() => facetCounts(f, 'nilai', nilaiStateSql as SQL<string>)),
    // Tempat magang: the latest magang's current place, as the filter reads it
    facetSlots(() => namedFacet(f, 'partner', sql<string>`${latestMagang.partnerId}::text`, (ids) => db.select({ id: partners.id, name: partners.name }).from(partners).where(inArray(partners.id, ids)))),
    facetSlots(() => namedFacet(f, 'kelas', openKelas, (ids) => db.select({ id: cohorts.id, name: cohorts.label }).from(cohorts).where(inArray(cohorts.id, ids)), { value: NO_KELAS, label: 'Tanpa kelas' })),
    facetSlots(() => facetCounts(f, 'angkatan', sql<string>`${studentProfiles.angkatan}::text`)),
    facetSlots(() => db.select({ code: jurusan.code }).from(jurusan).orderBy(asc(jurusan.code))),
  ])
  return {
    // Newest first
    intakeYear: withZeros([...intakeYear.keys()].sort().reverse(), intakeYear),
    intakeWave: withZeros(INTAKE_WAVES, intakeWave),
    level: withZeros(LEVELS, level),
    jurusan: withZeros(allJurusan.map((j) => j.code), byJurusan),
    status: withZeros(studentStatusEnum.enumValues, status),
    payment: withZeros(PAYMENTS, payment),
    gender: withZeros(genderEnum.enumValues, gender),
    supervisor,
    wisuda: withZeros(WISUDA_WORDS, wisuda),
    alumni: withZeros(alumniStatusEnum.enumValues, alumni),
    origin: withZeros(['baru', 'lanjut'], origin),
    login: withZeros(LOGIN_STATES, login),
    magang: withZeros(MAGANG_STATES, magang),
    nilai: withZeros(NILAI_STATES, nilai),
    partner,
    kelas,
    // Newest first, as Tahun masuk
    angkatan: withZeros([...angkatan.keys()].sort((a, b) => Number(b) - Number(a)), angkatan),
  }
}

/** How many entries the list shows for this search and these filters: its `total`, without the page or the filter counts. */
export async function countMatching(f: StudentFilter): Promise<number> {
  const counted = db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .$dynamic()
  // The wisuda view is joined only when a wisuda filter reads its word
  const { n } = firstRow(await (f.wisuda?.length ? counted.leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id)) : counted).where(studentWhere(f)))
  return n
}

export async function listStudents(q: StudentFilter & Sorting & { page: number; pageSize: number }): Promise<StudentPage> {
  const [total, rows] = await Promise.all([
    countMatching(q),
    selectSummaries().where(studentWhere(q)).orderBy(...orderBy(q)).limit(q.pageSize).offset((q.page - 1) * q.pageSize),
  ])
  return { items: summaries(rows), page: q.page, pageSize: q.pageSize, total }
}

/** The Lunas tiles and every filter's counts for this search and these filters, each count in a filter-count slot. */
export async function studentFacets(f: StudentFilter): Promise<StudentFacets> {
  // The wisuda view is joined only when a wisuda filter reads its word
  const wisuda = !!f.wisuda?.length
  const distinctStudents = db
    .selectDistinctOn([students.id], { totalFee: students.totalFee, outstandingBalance: students.outstandingBalance, lunasConfirmedAt: studentProfiles.lunasConfirmedAt })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .$dynamic()
  const [counted, facet] = await Promise.all([
    // One row per distinct student among the matching rows: payment is one account per student
    facetSlots(() =>
      db
        .select({
          // A ticked entry with no Total bayar is lunas (paymentOf)
          lunas: sql<number>`count(*) filter (where m.outstanding_balance <= 0 or (m.total_fee is null and m.lunas_confirmed_at is not null))`.mapWith(Number),
          belumLunas: sql<number>`count(*) filter (where m.outstanding_balance > 0)`.mapWith(Number),
          belumDiisi: sql<number>`count(*) filter (where m.total_fee is null and m.lunas_confirmed_at is null)`.mapWith(Number),
          outstanding: sql<number>`coalesce(sum(greatest(m.outstanding_balance, 0)), 0)`.mapWith(Number),
        })
        // Totals skip the payment filter, as its facet does, so the web's Lunas / Belum lunas tiles keep their numbers when one is picked
        .from((wisuda ? distinctStudents.leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id)) : distinctStudents).where(studentWhere(f, 'payment')).as('m')),
    ),
    facets(f),
  ])
  return { totals: firstRow(counted), facets: facet }
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'nik', header: 'NIK', example: '', text: true },
  { key: 'name', header: 'Nama', example: '' },
  { key: 'gender', header: 'Gender', example: '' },
  { key: 'birthPlace', header: 'Tempat lahir', example: '' },
  { key: 'birthDate', header: 'Tanggal lahir', example: '', text: true },
  { key: 'intakeYear', header: 'Tahun masuk', example: '' },
  { key: 'intakeWave', header: 'Gelombang masuk', example: '' },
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
  { key: 'login', header: 'Akun login', example: '' },
  { key: 'address', header: 'Alamat', example: '' },
  { key: 'emergencyName', header: 'Kontak darurat', example: '' },
  { key: 'emergencyRelation', header: 'Hubungan kontak darurat', example: '' },
  { key: 'emergencyPhone', header: 'No HP kontak darurat', example: '', text: true },
  { key: 'cohort', header: 'Kelas', example: '' },
  // The latest magang: its current place, dosen, Mulai, Kembali (not a Berhenti day, M-25) and the day its laporan came in
  { key: 'ojtPartner', header: 'Tempat magang', example: '' },
  { key: 'supervisor', header: 'Dosen pembimbing', example: '' },
  { key: 'magangStart', header: 'Mulai magang', example: '' },
  { key: 'magangEnd', header: 'Kembali dari tempat magang', example: '' },
  { key: 'laporan', header: 'Laporan diterima', example: '' },
  { key: 'ujianLaporanNilai', header: 'Nilai ujian laporan magang', example: '' },
]

const col = (key: string, header: string): Column => ({ key, header, example: '' })
// Each Magang list's own file (spec §5.3, M-25): who, then what that list is about
const MAGANG_EXPORT: Record<MagangState, Column[]> = {
  belum: [col('stoppedAt', 'Pernah berhenti di')],
  sedang: [col('ojtPartner', 'Tempat magang'), col('supervisor', 'Dosen pembimbing'), col('magangStart', 'Mulai magang'), col('months', 'Lama (bulan)')],
  // No nilai yet: the ujian laporan magang is graded once the laporan is in
  menunggu_laporan: [col('ojtPartner', 'Tempat magang'), col('supervisor', 'Dosen pembimbing'), col('magangEnd', 'Kembali dari tempat magang'), col('tuition', 'Biaya kuliah')],
  // D3 with the laporan in and the tugas akhir still to come: the same columns as Menunggu lunas
  tugas_akhir: [col('ojtPartner', 'Tempat magang'), col('supervisor', 'Dosen pembimbing'), col('laporan', 'Laporan diterima'), col('ujianLaporanNilai', 'Nilai ujian laporan magang'), col('tugasAkhirNilai', 'Nilai tugas akhir'), col('tuition', 'Biaya kuliah')],
  menunggu_lunas: [col('ojtPartner', 'Tempat magang'), col('supervisor', 'Dosen pembimbing'), col('laporan', 'Laporan diterima'), col('ujianLaporanNilai', 'Nilai ujian laporan magang'), col('tugasAkhirNilai', 'Nilai tugas akhir'), col('tuition', 'Biaya kuliah')],
}
// An exam's nilai in a file: the average of its three dosen, or how many of them are done
const nilaiText = (n: { average: number | null; done: number }) => n.average ?? `${n.done} dari 3 dosen`
// The ujian laporan once the magang ended Kembali (before that there is none to grade)
const ujianLaporanText = (s: StudentSummary) => (s.magang.endedAs === 'kembali' ? nilaiText(s.magang.ujianLaporan) : '')
const MAGANG_BASE = [col('nim', 'NIM'), col('name', 'Nama'), col('level', 'Program'), col('jurusan', 'Jurusan'), col('cohort', 'Kelas'), col('angkatan', 'Angkatan')]

// Whole months from the WITA day `from` to today
function monthsSince(from: string): number {
  const [y1, m1, d1] = dayParts(from)
  const [y2, m2, d2] = dayParts(witaDate(new Date()))
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0)
}

const LOGIN_STATE_LABELS = { belum_aktif: 'Belum aktif', menunggu: 'Menunggu login', kedaluwarsa: 'Kedaluwarsa', aktif: 'Aktif' } as const

function originText({ kind, fromLevel, fromStatus }: StudentSummary['origin']) {
  if (kind === 'baru') return 'Baru'
  return `Lanjut dari ${fromLevel?.toUpperCase()} (${fromStatus ? STUDENT_STATUS_LABELS[fromStatus] : 'sebelum sistem'})`
}

/**
 * The Excel file of every student the filter matches. With one Magang list picked (`magang` of one state), it is that
 * list's file, with its own columns and name; otherwise the whole student file.
 */
export async function exportStudents(q: StudentFilter & Sorting, actor: Actor): Promise<{ file: Uint8Array; filename: string }> {
  const rows = summaries(await selectSummaries().where(studentWhere(q)).orderBy(...orderBy(q)))
  // The file leaves with NIK, phone and payments in it, so who took it and how much is kept
  const { sort: _sort, dir: _dir, ...filter } = q
  const audit: AuditEntry = { actorId: actor.id, action: 'student.exported', entityType: 'student', after: { count: rows.length, filter }, ip: actor.ip }
  const list = q.magang?.length === 1 ? q.magang[0] : undefined
  if (list) {
    const file = await writeSheet([...MAGANG_BASE, ...MAGANG_EXPORT[list]], rows.map((s) => ({
      nim: s.nim,
      name: s.name,
      level: s.level.toUpperCase(),
      jurusan: s.jurusan.code,
      cohort: s.cohort?.name ?? '',
      angkatan: s.angkatan,
      stoppedAt: s.magang.endedAs === 'berhenti' ? s.ojtPartner?.name ?? '' : '',
      ojtPartner: s.ojtPartner?.name ?? '',
      supervisor: s.supervisor?.name ?? '',
      magangStart: s.magang.startedOn ?? '',
      months: s.magang.startedOn ? monthsSince(s.magang.startedOn) : '',
      magangEnd: s.magang.endedAs === 'kembali' ? s.magang.endedOn ?? '' : '',
      laporan: s.magang.laporan?.receivedOn ?? '',
      ujianLaporanNilai: ujianLaporanText(s),
      // The row's own tugas akhir nilai, as the list shows it (SAK-37); none given before the document is in
      tugasAkhirNilai: hasTugasAkhir(s.level) ? nilaiText(s.magang.tugasAkhir ?? { average: null, done: 0 }) : '',
      tuition: tuitionLunas(s) ? lunasByTick(s) ? 'Lunas, dikonfirmasi keuangan' : 'Lunas' : s.totalFee === null || s.outstandingBalance === null ? 'Total bayar belum diisi' : `sisa ${rupiah(s.outstandingBalance)}`,
    })))
    await recordDownload(audit)
    return { file, filename: `magang-${list}.xlsx` }
  }
  const file = await writeSheet(EXPORT_COLUMNS, rows.map((s) => ({
    nim: s.nim,
    nik: s.nik ?? '',
    name: s.name,
    gender: GENDER_LABELS[s.gender],
    birthPlace: s.birthPlace ?? '',
    birthDate: s.birthDate ?? '',
    intakeYear: s.intakeYear,
    intakeWave: INTAKE_WAVE_LABELS[s.intakeWave],
    angkatan: s.angkatan ?? '',
    level: s.level.toUpperCase(),
    origin: originText(s.origin),
    jurusan: s.jurusan.code,
    status: STUDENT_STATUS_LABELS[s.status],
    statusSince: s.statusSince ?? '',
    wisuda: s.graduation ? WISUDA_WORD_LABELS[s.graduation.word] : '',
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
    address: s.address ?? '',
    emergencyName: s.emergencyName ?? '',
    emergencyRelation: s.emergencyRelation ?? '',
    emergencyPhone: s.emergencyPhone ?? '',
    login: LOGIN_STATE_LABELS[s.loginState],
    cohort: s.cohort?.name ?? '',
    ojtPartner: s.ojtPartner?.name ?? '',
    supervisor: s.supervisor?.name ?? '',
    magangStart: s.magang.startedOn ?? '',
    magangEnd: s.magang.endedAs === 'kembali' ? s.magang.endedOn ?? '' : '',
    laporan: s.magang.laporan?.receivedOn ?? '',
    ujianLaporanNilai: ujianLaporanText(s),
  })))
  await recordDownload(audit)
  return { file, filename: 'database-mahasiswa.xlsx' }
}
