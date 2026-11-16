import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { driveFileUrl, getDrive } from '../../lib/google-drive.ts'
import { logger } from '../../lib/logger.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { witaDate } from '../../lib/time.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { syncKasir } from '../kasir/service.ts'
import { users } from '../auth/schema.ts'
import { MAX_FILE_BYTES, sniffFileType } from '../files/service.ts'
import { jurusan } from '../jurusan/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { assertLecturer, mapPgError } from '../students/service.ts'
import { currentRound, lockRounds, waitingCandidates } from './rounds.ts'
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
  // The laporan in Google Drive; who may open it is decided by the folder's sharing
  laporan: z.object({ driveId: z.string(), name: z.string(), url: z.string(), uploadedAt: z.string() }),
  tuition: z.object({ totalFee: z.number().int().nullable(), outstandingBalance: z.number().int().nullable(), lunas: z.boolean() }),
  feePaidAt: z.string().nullable(),
  status: GraduationStatus,
  reason: z.string().nullable(),
}).openapi('GraduationCandidate')
export type Candidate = z.infer<typeof Candidate>

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const roundNotFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
const notStudying = () => new AppError(409, 'NOT_STUDYING', 'Hanya mahasiswa Training yang bisa diluluskan: semua program wajib magang')
const tuitionUnpaid = () => new AppError(409, 'TUITION_UNPAID', 'Biaya kuliah mahasiswa ini belum lunas atau belum diisi, jadi belum bisa diluluskan')
const lulusLocked = () => new AppError(409, 'LULUS_LOCKED', 'Lulus hanya bisa dibatalkan selama mahasiswa masih Bisa wisuda, biaya wisudanya belum ditandai dibayar, dan belum punya status alumni')
const hasLaterProgram = () => new AppError(409, 'HAS_LATER_PROGRAM', 'Lulus tidak bisa dibatalkan: mahasiswa ini sudah lanjut ke program berikutnya berdasarkan kelulusan ini')
// Syarat lulus besides the laporan itself: magang (every program has one, so the student is in Training) and biaya kuliah lunas
function assertMayGraduate(p: { status: string; totalFee: number | null; outstandingBalance: number | null }): void {
  if (p.status !== 'training') throw notStudying()
  if (!tuitionLunas(p)) throw tuitionUnpaid()
}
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
    })
    .from(graduationCandidates)
    .innerJoin(studentProfiles, eq(studentProfiles.id, graduationCandidates.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))

export type CandidateRow = Awaited<ReturnType<typeof selectCandidates>>[number]

export const toCandidate = ({ c, totalFee, outstandingBalance, hasLaterProgram, ...r }: CandidateRow): Candidate => ({
  ...r,
  id: c.id,
  studentProfileId: c.studentProfileId,
  laporan: { driveId: c.laporanDriveId, name: c.laporanName, url: driveFileUrl(c.laporanDriveId), uploadedAt: c.laporanUploadedAt.toISOString() },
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

/**
 * Uploading the approved laporan akhir makes a student eligible. The PDF goes to Google Drive, named
 * "NIM - Nama - D1 FBS - Laporan akhir.pdf"; only its Drive id and name are kept. A new candidate joins the open round if its
 * payment deadline (a WITA date) hasn't passed, and otherwise waits for the next one. Uploading again replaces the
 * file, and the old one goes to the Drive trash once the new one is saved. A student's first laporan also makes them
 * Lulus, dated that WITA day; this is the only place a student becomes Lulus.
 */
export async function uploadLaporan(input: { studentProfileId: string; file: File }, actor: Actor, now = new Date()): Promise<Candidate> {
  if (!actor.id) throw new Error('uploadLaporan needs a signed-in actor')
  const actorId = actor.id
  const { file } = input
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  // A PDF by name and by its first bytes, so a renamed image is refused
  if (!file.name.toLowerCase().endsWith('.pdf') || sniffFileType(bytes.subarray(0, 8)) !== 'pdf') {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Laporan harus berupa file PDF')
  }
  // Before the transaction (it share-locks the student row the sync updates), and before Drive so a refusal leaves no file
  await syncKasir()
  const drive = getDrive()
  // A first look, outside any transaction: refuse early and name the file, without holding a lock during the upload
  const [profile] = await db
    .select({ nim: students.nim, name: users.name, level: studentProfiles.level, jurusanCode: jurusan.code, candidate: graduationCandidates.status, status: studentProfiles.status, totalFee: students.totalFee, outstandingBalance: students.outstandingBalance })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(graduationCandidates, eq(graduationCandidates.studentProfileId, studentProfiles.id))
    .where(eq(studentProfiles.id, input.studentProfileId))
  if (!profile) throw studentNotFound()
  // Already Lulus with no wisuda record: a graduate from before these records existed. The laporan gives them one.
  if (!profile.candidate && profile.status !== 'lulus') assertMayGraduate(profile)
  // The program is in the name: someone who continued to another program has two laporan under one NIM
  const uploaded = await drive.upload({ name: `${profile.nim} - ${profile.name} - ${profile.level.toUpperCase()} ${profile.jurusanCode} - Laporan akhir.pdf`, bytes, mimeType: 'application/pdf' })
  let result: { candidate: Candidate; replaced: string | null }
  try {
    result = await db.transaction(async (tx) => {
      // The rounds lock comes first, as in closing a round, so the two can't each wait for what the other holds
      await lockRounds(tx)
      // Two uploads for the same student wait for each other here; 'no key update' still lets other rows point at the profile
      const [locked] = await tx
        .select({ id: studentProfiles.id, studentId: studentProfiles.studentId, status: studentProfiles.status, statusSince: studentProfiles.statusSince })
        .from(studentProfiles)
        .where(eq(studentProfiles.id, input.studentProfileId))
        .for('no key update')
      if (!locked) throw studentNotFound()
      // The payment is the student's, shared by their programs: share-locked after the profile, as updateStudent locks it
      const [payment] = await tx.select({ totalFee: students.totalFee, outstandingBalance: students.outstandingBalance }).from(students).where(eq(students.id, locked.studentId)).for('share')
      // A graduate's laporan can be replaced too (the wrong PDF, or a file lost in Drive): only the file changes
      const [existing] = await tx.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, locked.id))
      if (!existing && locked.status !== 'lulus') assertMayGraduate({ ...locked, ...payment })
      let becameLulus = false

      const laporan = { laporanDriveId: uploaded.id, laporanName: uploaded.name, laporanUploadedAt: now, laporanUploadedById: actorId, updatedAt: new Date() }
      let id: string
      if (existing && existing.status !== 'dikeluarkan') {
        await tx.update(graduationCandidates).set(laporan).where(eq(graduationCandidates.id, existing.id))
        id = existing.id
      } else {
        const round = await currentRound(tx)
        const roundId = round && witaDate(now) <= round.paymentDeadline ? round.id : null
        // Someone taken out of wisuda comes back as a fresh candidate, keeping their fee tick
        const placed = { ...laporan, roundId, removedFromRoundId: null, status: 'calon' as const, reason: null }
        if (existing) {
          await tx.update(graduationCandidates).set(placed).where(eq(graduationCandidates.id, existing.id))
          id = existing.id
        } else {
          const [row] = await tx.insert(graduationCandidates).values({ ...placed, studentProfileId: locked.id, trainingSince: locked.status === 'training' ? locked.statusSince : null }).returning({ id: graduationCandidates.id })
          id = row.id
          if (locked.status !== 'lulus') {
            await tx.update(studentProfiles).set({ status: 'lulus', statusSince: witaDate(now), updatedAt: new Date() }).where(eq(studentProfiles.id, locked.id))
            becameLulus = true
          }
        }
      }
      const [row] = await selectCandidates(tx).where(eq(graduationCandidates.id, id))
      const candidate = toCandidate(row)
      // Status and fee tick apart, as the wisuda actions record them: the audit reader's view leaves the fee out
      const before = existing
        ? { driveId: existing.laporanDriveId, name: existing.laporanName, status: existing.status, feePaid: existing.feePaidAt !== null }
        : becameLulus ? { studentStatus: locked.status } : undefined
      const after = { nim: candidate.nim, driveId: uploaded.id, name: uploaded.name, status: row.c.status, feePaid: row.c.feePaidAt !== null, ...(becameLulus && { studentStatus: 'lulus' }) }
      await recordAudit({ actorId, action: 'graduation.laporan_uploaded', entityType: 'graduation_candidate', entityId: id, before, after, ip: actor.ip }, tx)
      return { candidate, replaced: existing?.laporanDriveId ?? null }
    })
  } catch (err) {
    // Saving failed after the file reached Drive: take it back out, so Drive holds no laporan the system doesn't know
    await drive.trash(uploaded.id).catch((e: unknown) => logger.error({ err: e, driveId: uploaded.id }, 'uploaded laporan not trashed after a failed save'))
    throw err
  }
  if (result.replaced) {
    // An error, not a warning: the dialog promised the old file goes to the trash, and nobody else will notice it stayed
    await drive.trash(result.replaced).catch((e: unknown) => logger.error({ err: e, driveId: result.replaced }, 'replaced laporan not trashed'))
  }
  return result.candidate
}

export const CancelLulusBody = z.object({ studentProfileId: z.uuid() })

/** The way back from Lulus for a laporan uploaded for the wrong student: back to Training, where every Lulus student came from; drops the wisuda record and trashes the laporan. */
export async function cancelLulus(input: z.infer<typeof CancelLulusBody>, actor: Actor, now = new Date()): Promise<void> {
  let driveId: string
  try {
    driveId = await db.transaction(async (tx) => {
      // The rounds lock first, in the same order as closing a round
      await lockRounds(tx)
      const [locked] = await tx
        .select({ id: studentProfiles.id, status: studentProfiles.status, alumniStatus: studentProfiles.alumniStatus, ojtPartnerId: studentProfiles.ojtPartnerId, supervisorId: studentProfiles.supervisorId })
        .from(studentProfiles)
        .where(eq(studentProfiles.id, input.studentProfileId))
        .for('no key update')
      if (!locked) throw studentNotFound()
      // Lock the record too: fee ticks, wisuda actions and closing a round lock this row, not the profile
      const [record] = await tx.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, locked.id)).for('update')
      if (locked.status !== 'lulus' || !record || record.status !== 'calon' || record.feePaidAt || locked.alumniStatus) throw lulusLocked()
      // The later program was started on the strength of this graduation; Lanjut program locks this row too, so the two can't cross
      if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, locked.id))).length) throw hasLaterProgram()
      // Back to Training on the same terms as any other way in: a tempat OJT, and a pembimbing who is still an active dosen
      if (!locked.ojtPartnerId || !locked.supervisorId) throw new AppError(400, 'PLACEMENT_REQUIRED', 'Mahasiswa ini belum punya tempat OJT dan dosen pembimbing. Isi keduanya dulu di data mahasiswa.')
      await assertLecturer(tx, locked.supervisorId, 'Dosen pembimbing mahasiswa ini sudah tidak aktif. Ganti pembimbingnya dulu di data mahasiswa.')
      await tx.delete(graduationCandidates).where(eq(graduationCandidates.id, record.id))
      // With the day Training began, as it was before the laporan; today only for a record that never kept it
      await tx.update(studentProfiles).set({ status: 'training', statusSince: record.trainingSince ?? witaDate(now), updatedAt: new Date() }).where(eq(studentProfiles.id, locked.id))
      await recordAudit({ actorId: actor.id, action: 'student.lulus_cancelled', entityType: 'student', entityId: locked.id, before: { status: 'lulus', laporanDriveId: record.laporanDriveId, laporanName: record.laporanName }, after: { status: 'training' }, ip: actor.ip }, tx)
      return record.laporanDriveId
    })
  } catch (err) {
    throw mapPgError(err)
  }
  // getDrive() throws at once when Drive is not set up; the cancel is already saved, so only log
  try {
    await getDrive().trash(driveId)
  } catch (e) {
    logger.error({ err: e, driveId }, 'cancelled laporan not trashed')
  }
}
