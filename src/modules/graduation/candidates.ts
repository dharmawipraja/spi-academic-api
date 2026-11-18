import { asc, eq, inArray } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { driveFileUrl } from '../../lib/google-drive.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { waitingCandidates } from './rounds.ts'
import { graduationCandidates, graduationResults, graduationRounds } from './schema.ts'
import { GRADUATION_STATUS_LABELS, GraduationStatus, displayStatus, tuitionLunas } from './status.ts'
import { hasLaterEntry } from '../students/filter.ts'


export const Candidate = z.object({
  id: z.string(),
  studentProfileId: z.string(),
  nim: z.string(),
  name: z.string(),
  jurusanCode: z.string(),
  level: z.enum(LEVELS),
  phone: z.string().nullable(),
  // The laporan in Google Drive, on the latest magang (who may open it is decided by the folder's sharing); receivedOn
  // is the WITA day it came in. Null only on data that breaks "Lulus has a laporan" (src/db/invariants.ts).
  laporan: z.object({ driveId: z.string(), name: z.string(), url: z.string(), receivedOn: z.string() }).nullable(),
  tuition: z.object({ totalFee: z.number().int().nullable(), outstandingBalance: z.number().int().nullable(), lunas: z.boolean() }),
  feePaidAt: z.string().nullable(),
  status: GraduationStatus,
  reason: z.string().nullable(),
}).openapi('GraduationCandidate')
export type Candidate = z.infer<typeof Candidate>

const roundNotFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
export const alreadyGraduated = () => new AppError(409, 'ALREADY_GRADUATED', 'Mahasiswa ini sudah diwisuda')

export const selectCandidates = (tx: DbOrTx = db) =>
  tx
    .select({
      c: graduationCandidates,
      nim: students.nim,
      name: users.name,
      phone: users.phone,
      jurusanCode: jurusan.code,
      level: studentProfiles.level,
      totalFee: students.totalFee,
      outstandingBalance: students.outstandingBalance,
      // The student went on to another program (Lanjut program) from this one
      hasLaterProgram: hasLaterEntry,
      laporan: { driveId: latestMagang.laporanDriveId, name: latestMagang.laporanName, receivedOn: latestMagang.laporanReceivedOn },
    })
    .from(graduationCandidates)
    .innerJoin(studentProfiles, eq(studentProfiles.id, graduationCandidates.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, graduationCandidates.studentProfileId))

export type CandidateRow = Awaited<ReturnType<typeof selectCandidates>>[number]

export const toCandidate = ({ c, totalFee, outstandingBalance, hasLaterProgram, laporan: l, ...r }: CandidateRow): Candidate => ({
  ...r,
  id: c.id,
  studentProfileId: c.studentProfileId,
  laporan: l?.driveId && l.name && l.receivedOn ? { driveId: l.driveId, name: l.name, url: driveFileUrl(l.driveId), receivedOn: l.receivedOn } : null,
  tuition: { totalFee, outstandingBalance, lunas: tuitionLunas({ totalFee, outstandingBalance, hasLaterProgram }) },
  feePaidAt: c.feePaidAt?.toISOString() ?? null,
  status: displayStatus(c),
  reason: c.reason,
})

const candidatesWhere = async (where: SQL, tx: DbOrTx = db) => (await selectCandidates(tx).where(where).orderBy(asc(students.nim))).map(toCandidate)

/** The students in a round, by NIM. A closed round lists what each ended as, even after they moved on to a later round. */
export async function listCandidates(roundId: string): Promise<Candidate[]> {
  const [round] = await db.select({ id: graduationRounds.id, closedAt: graduationRounds.closedAt }).from(graduationRounds).where(eq(graduationRounds.id, roundId))
  if (!round) throw roundNotFound()
  if (!round.closedAt) return candidatesWhere(eq(graduationCandidates.roundId, roundId))
  const results = await db.select().from(graduationResults).where(eq(graduationResults.roundId, roundId))
  if (!results.length) return []
  const ended = new Map(results.map((r) => [r.studentProfileId, r]))
  const now = await candidatesWhere(inArray(graduationCandidates.studentProfileId, [...ended.keys()]))
  return now.map((c) => ({ ...c, status: ended.get(c.studentProfileId)!.outcome, reason: ended.get(c.studentProfileId)!.reason }))
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'name', header: 'Nama', example: '' },
  { key: 'jurusan', header: 'Jurusan', example: '' },
  { key: 'level', header: 'Program', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
  { key: 'tuition', header: 'Biaya kuliah', example: '' },
  { key: 'fee', header: 'Biaya wisuda', example: '' },
  { key: 'status', header: 'Status wisuda', example: '' },
  { key: 'reason', header: 'Alasan', example: '' },
]

/** The round's list as filtered on the page (status chip and search box), for staff to message students themselves */
export async function exportCandidates(roundId: string, filter: { status?: GraduationStatus; search?: string }, actor: Actor): Promise<Uint8Array> {
  const term = filter.search?.trim().toLowerCase()
  const rows = (await listCandidates(roundId))
    .filter((c) => !filter.status || c.status === filter.status)
    .filter((c) => !term || c.name.toLowerCase().includes(term) || c.nim.toLowerCase().includes(term))
  await recordAudit({ actorId: actor.id, action: 'graduation.exported', entityType: 'graduation_round', entityId: roundId, after: { count: rows.length, filter }, ip: actor.ip })
  return writeSheet(EXPORT_COLUMNS, rows.map((c) => ({
    nim: c.nim,
    name: c.name,
    jurusan: c.jurusanCode,
    level: c.level.toUpperCase(),
    phone: c.phone ?? '',
    tuition: c.tuition.lunas ? 'Lunas' : c.tuition.totalFee === null ? 'Belum diisi' : (c.tuition.outstandingBalance ?? ''),
    fee: c.feePaidAt ? 'Sudah' : 'Belum',
    status: GRADUATION_STATUS_LABELS[c.status],
    reason: c.reason ?? '',
  })))
}

/** Students on the Menunggu gelombang berikutnya list */
export const listWaiting = (): Promise<Candidate[]> => candidatesWhere(waitingCandidates)
