import { asc, eq, inArray } from 'drizzle-orm'
import { IsoDay, IsoInstant } from '../../lib/openapi.ts'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { studentDocumentUrl } from '../students/service.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordDownload } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { correctable } from './attendance.ts'
import { graduationRounds, wisudaEntries, wisudaOutcomeEnum, wisudaRecords } from './schema.ts'
import { WISUDA_WORDS, WISUDA_WORD_LABELS, WaitingBecause, WisudaWord, missingOf, wisudaStatus } from './words.ts'

export const WisudaOutcome = z.enum(wisudaOutcomeEnum.enumValues).openapi('WisudaOutcome')
// The export's status filter. An open gelombang filters by each student's word; a closed one by what each ended as, so
// today's word (waiting, Sudah diwisuda...) never stands in for the outcome: Sudah diwisuda is Hadir.
export const ExportWord = z.enum([...WISUDA_WORDS, 'tidak_hadir']).openapi('ExportWord')
// The Wisuda page's sort (web visibleCandidates), so a download keeps the order on screen (SAK-101)
export const CANDIDATE_SORTS = ['nim', 'name', 'status'] as const
export type ListOrder = { search?: string; sort?: (typeof CANDIDATE_SORTS)[number]; dir?: 'asc' | 'desc' }
function onScreen<C extends { nim: string; name: string; word: WisudaWord }>(rows: C[], o: ListOrder): C[] {
  const q = o.search?.trim().toLowerCase()
  const key = (c: C) => (o.sort === 'name' ? c.name.toLowerCase() : o.sort === 'status' ? WISUDA_WORDS.indexOf(c.word) : c.nim)
  const sign = o.dir === 'desc' ? -1 : 1
  return rows.filter((c) => !q || c.name.toLowerCase().includes(q) || c.nim.toLowerCase().includes(q))
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)]
      return (x < y ? -1 : x > y ? 1 : 0) * sign
    })
}
export type ExportWord = z.infer<typeof ExportWord>

// A student on the Wisuda page's lists: the word and what's missing (wisuda_status), with what the page shows beside it.
// id is the wisuda record's, which the actions take. lunas: biaya kuliah, as the word reads it. sisa: what is left of
// biaya kuliah while it isn't lunas (null when lunas, or when kasir has no Total bayar). round: the gelombang the row is
// in. outcome: what the student ended a closed gelombang as, on that gelombang's list (null on every other list).
// correctable: Koreksi kehadiran takes that outcome (attendance.ts correctable), so the page doesn't work the rule out itself.
// laporan is null only on data that breaks "Lulus has a laporan" (src/db/invariants.ts).
export const Candidate = z.object({
  id: z.string(),
  studentProfileId: z.string(),
  nim: z.string(),
  name: z.string(),
  jurusan: z.string(),
  level: z.enum(LEVELS),
  phone: z.string().nullable(),
  word: WisudaWord,
  missing: z.array(z.string()),
  feePaidAt: IsoInstant.nullable(),
  tidakIkutReason: z.string().nullable(),
  batalReason: z.string().nullable(),
  waitingBecause: WaitingBecause.nullable(),
  lastRoundName: z.string().nullable(),
  laporan: z.object({ name: z.string(), url: z.string(), receivedOn: IsoDay }).nullable(),
  lunas: z.boolean(),
  sisa: z.number().int().nullable(),
  round: z.object({ id: z.string(), name: z.string() }).nullable(),
  outcome: WisudaOutcome.nullable(),
  correctable: z.boolean(),
}).openapi('GraduationCandidate')
export type Candidate = z.infer<typeof Candidate>

const roundNotFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')

const selectCandidates = (tx: DbOrTx = db) =>
  tx
    .select({
      id: wisudaStatus.recordId,
      studentProfileId: wisudaStatus.studentProfileId,
      nim: students.nim,
      name: users.name,
      jurusan: jurusan.code,
      level: studentProfiles.level,
      phone: users.phone,
      word: wisudaStatus.word,
      feePaidAt: wisudaStatus.feePaidAt,
      lunas: wisudaStatus.lunas,
      outstandingBalance: students.outstandingBalance,
      tidakIkutReason: wisudaStatus.tidakIkutReason,
      batalReason: wisudaRecords.batalReason,
      waitingBecause: wisudaStatus.waitingBecause,
      lastRoundName: wisudaStatus.lastRoundName,
      laporan: { driveId: latestMagang.laporanDriveId, name: latestMagang.laporanName, receivedOn: latestMagang.laporanReceivedOn },
      round: { id: graduationRounds.id, name: graduationRounds.name },
    })
    .from(wisudaStatus)
    .innerJoin(wisudaRecords, eq(wisudaRecords.id, wisudaStatus.recordId))
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, wisudaStatus.studentProfileId))
    .leftJoin(graduationRounds, eq(graduationRounds.id, wisudaStatus.roundId))

type CandidateRow = Awaited<ReturnType<typeof selectCandidates>>[number]

const toCandidate = ({ outstandingBalance, laporan: l, round, feePaidAt, ...r }: CandidateRow): Candidate => {
  const sisa = r.lunas ? null : outstandingBalance
  return {
    ...r,
    missing: missingOf({ feePaidAt, lunas: r.lunas, sisa }),
    feePaidAt: feePaidAt?.toISOString() ?? null,
    laporan: l?.driveId && l.name && l.receivedOn ? { name: l.name, url: studentDocumentUrl(r.studentProfileId, 'laporan'), receivedOn: l.receivedOn } : null,
    sisa,
    round: round?.id ? round : null,
    outcome: null,
    correctable: false,
  }
}

const candidatesWhere = async (where: SQL, tx: DbOrTx = db) => (await selectCandidates(tx).where(where).orderBy(asc(students.nim))).map(toCandidate)

const roundOf = async (roundId: string) => {
  const [round] = await db.select({ id: graduationRounds.id, name: graduationRounds.name, closedAt: graduationRounds.closedAt }).from(graduationRounds).where(eq(graduationRounds.id, roundId))
  if (!round) throw roundNotFound()
  return round
}

/**
 * The students in a gelombang, by NIM. A closed one lists everyone who was in it, with their word now and what they ended
 * it as: the outcome, and the Tidak ikut reason.
 */
async function candidatesOf(round: Awaited<ReturnType<typeof roundOf>>): Promise<Candidate[]> {
  if (!round.closedAt) return candidatesWhere(eq(wisudaStatus.roundId, round.id))
  const entries = await db.select().from(wisudaEntries).where(eq(wisudaEntries.roundId, round.id))
  if (!entries.length) return []
  const ended = new Map(entries.map((e) => [e.studentProfileId, e]))
  const now = await candidatesWhere(inArray(wisudaStatus.studentProfileId, [...ended.keys()]))
  return now.map((c) => {
    const e = ended.get(c.studentProfileId)!
    return { ...c, tidakIkutReason: e.tidakIkutReason, outcome: e.outcome, correctable: correctable(e), round: { id: round.id, name: round.name } }
  })
}

export const listCandidates = async (roundId: string): Promise<Candidate[]> => candidatesOf(await roundOf(roundId))

/** Menunggu gelombang wisuda berikutnya, by NIM */
export const listWaiting = (): Promise<Candidate[]> => candidatesWhere(eq(wisudaStatus.word, 'menunggu'))

/** Batal wisuda, by NIM */
export const listBatal = (): Promise<Candidate[]> => candidatesWhere(eq(wisudaStatus.word, 'batal'))

const PERSON_COLUMNS: Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'name', header: 'Nama', example: '' },
  { key: 'jurusan', header: 'Jurusan', example: '' },
  { key: 'level', header: 'Program', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
]
const column = (key: string, header: string): Column => ({ key, header, example: '' })
const OPEN_COLUMNS = [...PERSON_COLUMNS, column('tuition', 'Biaya kuliah'), column('sisa', 'Sisa biaya kuliah'), column('fee', 'Biaya wisuda'), column('word', 'Status wisuda'), column('reason', 'Alasan')]
// No payment figures: they are today's, not the gelombang's (spec §6.5)
const CLOSED_COLUMNS = [...PERSON_COLUMNS, column('outcome', 'Hasil'), column('reason', 'Alasan')]
const WAITING_COLUMNS = [...PERSON_COLUMNS, column('because', 'Menunggu karena'), column('fee', 'Biaya wisuda')]
const OUTCOME_LABELS: Record<z.infer<typeof WisudaOutcome>, string> = { hadir: 'Diwisuda', tidak_hadir: 'Tidak hadir', tidak_ikut: 'Tidak ikut' }

const person = (c: Candidate) => ({ nim: c.nim, name: c.name, jurusan: c.jurusan, level: c.level.toUpperCase(), phone: c.phone ?? '' })
// "Gelombang 1 · 2027" is "gelombang-1-2027": letters, digits and dashes only, as it goes into the file name header
const slug = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * The gelombang's list as filtered on the page (word chip and search box), for staff to message students themselves,
 * named for the gelombang and the filter (spec §6.5). A closed gelombang lists what each student ended it as.
 */
export async function exportCandidates(roundId: string, { sort, dir, ...filter }: { word?: ExportWord } & ListOrder, actor: Actor): Promise<{ bytes: Uint8Array; filename: string }> {
  const round = await roundOf(roundId)
  const rows = onScreen((await candidatesOf(round))
    .filter((c) => !filter.word || (round.closedAt ? (c.outcome === 'hadir' ? 'sudah_diwisuda' : c.outcome) : c.word) === filter.word), { ...filter, sort, dir })
  const bytes = round.closedAt
    ? await writeSheet(CLOSED_COLUMNS, rows.map((c) => ({ ...person(c), outcome: c.outcome ? OUTCOME_LABELS[c.outcome] : '', reason: c.tidakIkutReason ?? '' })))
    : await writeSheet(OPEN_COLUMNS, rows.map((c) => ({
      ...person(c),
      tuition: c.lunas ? 'Lunas' : 'Belum lunas',
      // A number, so staff can add it up; empty when lunas, or when kasir has no Total bayar
      sisa: c.sisa ?? '',
      fee: c.feePaidAt ? 'Sudah' : 'Belum',
      word: WISUDA_WORD_LABELS[c.word],
      reason: c.tidakIkutReason ?? c.batalReason ?? '',
    })))
  await recordDownload({ actorId: actor.id, action: 'graduation.exported', entityType: 'graduation_round', entityId: roundId, after: { count: rows.length, filter }, ip: actor.ip })
  return { bytes, filename: `wisuda-${slug(round.name) || 'gelombang'}${filter.word ? `-${filter.word.replaceAll('_', '-')}` : ''}.xlsx` }
}

// Why a waiting student waits, as the Menunggu list says it (G-25)
function waitingText(c: Candidate): string {
  const because = c.waitingBecause
  if (because === 'tidak_ikut') return `Tidak ikut ${c.lastRoundName}${c.tidakIkutReason ? ` (${c.tidakIkutReason})` : ''}`
  if (because === 'tidak_hadir') return `Tidak hadir di ${c.lastRoundName}`
  if (because === 'lulus_setelah_tutup') return 'Lulus setelah Pendaftaran tutup'
  return 'Belum ada gelombang wisuda'
}

/** Menunggu gelombang wisuda berikutnya as an Excel file (G-24), with why each waits and whether the fee is already ticked */
export async function exportWaiting(order: ListOrder, actor: Actor): Promise<Uint8Array> {
  const rows = onScreen(await listWaiting(), order)
  const bytes = await writeSheet(WAITING_COLUMNS, rows.map((c) => ({ ...person(c), because: waitingText(c), fee: c.feePaidAt ? 'Sudah' : 'Belum' })))
  await recordDownload({ actorId: actor.id, action: 'graduation.exported', entityType: 'graduation_round', after: { count: rows.length, list: 'menunggu' }, ip: actor.ip })
  return bytes
}
