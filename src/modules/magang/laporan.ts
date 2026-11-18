import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { getDrive } from '../../lib/google-drive.ts'
import { logger } from '../../lib/logger.ts'
import { skipOf } from '../../lib/skip.ts'
import type { Named, Skip } from '../../lib/skip.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { MAX_FILE_BYTES, sniffFileType } from '../files/service.ts'
import { becomeLulus, joinableRound } from '../graduation/join.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../graduation/schema.ts'
import type { LulusVia } from '../graduation/schema.ts'
import { rupiah, tuitionLunas } from '../graduation/words.ts'
import { jurusan } from '../jurusan/schema.ts'
import { kasirSyncedAt, syncKasir } from '../kasir/service.ts'
import { partners } from '../partners/schema.ts'
import { Ids, targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { hasLaterEntry } from '../students/filter.ts'
import { addPeriod, currentPeriod, removeLatestPeriod } from '../students/periods.ts'
import type { Period } from '../students/periods.ts'
import { STUDENT_STATUS_LABELS, statusPeriods, studentProfiles, students } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, beforePlaceStart, isAway, mapPgError } from '../students/service.ts'
import { magang, magangPlaces } from './schema.ts'
import { MagangBulkResult } from './service.ts'

// What the upload does (spec §6.8): Lulus into the open gelombang, Lulus and waiting for the next one, the laporan kept
// until biaya kuliah is lunas, or a Lulus student's file replaced
export const LaporanOutcome = z.enum(['lulus_gelombang', 'lulus_menunggu', 'belum_lunas', 'ganti_file']).openapi('LaporanOutcome')
// roundName: the gelombang joined (lulus_gelombang only); sisa: what is left of biaya kuliah (belum_lunas only, null when
// kasir has no Total bayar). kasirSyncedAt: when the figures the decision used last came from kasir (null until the first
// sync since the API started); kasir down means the stored copy decided.
const KasirSyncedAt = z.string().nullable()
export const LaporanResult = z.object({ outcome: LaporanOutcome, roundName: z.string().nullable(), sisa: z.number().int().nullable(), kasirSyncedAt: KasirSyncedAt }).openapi('LaporanResult')
export type LaporanResult = z.infer<typeof LaporanResult>
type Outcome = Omit<LaporanResult, 'kasirSyncedAt'>
// The dialog's line, read before the file is sent. needsReturnDate: a Training student, whose upload also records Kembali.
export const LaporanPreview = LaporanResult.extend({ needsReturnDate: z.boolean() }).openapi('LaporanPreview')
export type LaporanPreview = z.infer<typeof LaporanPreview>

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const notStudying = (status: StudentStatus) => new AppError(409, 'NOT_STUDYING', status === 'naik_program'
  ? 'Data program ini sudah Naik program. Unggah laporan akhir di data programnya yang baru.'
  : status === 'lulus'
    ? 'Mahasiswa ini sudah Lulus, tetapi magang terakhirnya tidak punya laporan akhir. Minta Admin Sistem memeriksa datanya.'
    : `Statusnya ${STUDENT_STATUS_LABELS[status]}. Ubah statusnya ke In house dulu, lalu unggah laporan akhir.`)
const magangRequired = (message = 'Mahasiswa ini belum magang, atau magangnya berhenti. Mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang.') =>
  new AppError(409, 'MAGANG_REQUIRED', message)
const stepChanged = () => new AppError(409, 'LANGKAH_BERUBAH', 'Langkah terakhirnya sudah berubah. Muat ulang halaman, lalu coba lagi.')
const useUndoLaporan = () => new AppError(409, 'USE_URUNGKAN_LAPORAN', 'Lulus ini tercatat bersama unggah laporan akhir. Pakai Urungkan unggah laporan.')
const useUndoLulus = () => new AppError(409, 'USE_URUNGKAN_LULUS', 'Urungkan lulus dulu, lalu urungkan laporannya.')
// A status step after the laporan: Naik program can be undone first; any other is a later step, so the laporan stays
const laterThanLaporan = (p: Period) => p.status === 'naik_program'
  ? new AppError(409, 'LANGKAH_BERUBAH', `Sudah Naik program${p.startedOn ? ` sejak ${formatTanggal(p.startedOn)}` : ''}. Urungkan lanjut program dulu, lalu urungkan laporannya.`)
  : new AppError(409, 'LANGKAH_BERUBAH', `Statusnya ${STUDENT_STATUS_LABELS[p.status]}${p.startedOn ? ` sejak ${formatTanggal(p.startedOn)}` : ''}, setelah laporan ini diterima, jadi unggahannya tidak bisa diurungkan. Bila filenya salah, unggah yang benar${p.status === 'in_house' ? '' : ' setelah ia kembali In house'} untuk menggantinya.`)
// Tanggal kembali is the Training student's Kembali; anyone else's is recorded already, or never was
const returnedOnRefused = (endedOn: string | null | undefined) => new AppError(400, 'TANGGAL_KEMBALI_BUKAN_TRAINING', endedOn
  ? `Kembali dari tempat magangnya sudah tercatat ${formatTanggal(endedOn)}. Kosongkan Tanggal kembali, lalu unggah lagi.`
  : 'Tanggal kembali hanya untuk mahasiswa Training. Kosongkan Tanggal kembali, lalu unggah lagi.')
const syncedAt = () => kasirSyncedAt()?.toISOString() ?? null

/** The entry as the laporan rules read it: its current period, payment and latest magang with its current place */
async function lookAt(tx: DbOrTx, profileId: string) {
  const [row] = await tx
    .select({ nim: students.nim, name: users.name, level: studentProfiles.level, jurusanCode: jurusan.code,
      totalFee: students.totalFee, outstandingBalance: students.outstandingBalance, hasLaterProgram: hasLaterEntry })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(eq(studentProfiles.id, profileId))
  if (!row) throw studentNotFound()
  const period = await currentPeriod(tx, profileId)
  const [latest] = await tx.select().from(magang).where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1)
  const [place] = latest
    ? await tx.select({ name: partners.name, startedOn: magangPlaces.startedOn }).from(magangPlaces).innerJoin(partners, eq(partners.id, magangPlaces.partnerId))
      .where(eq(magangPlaces.magangId, latest.id)).orderBy(sql`${magangPlaces.startedOn} desc nulls last`).limit(1)
    : []
  return { ...row, period, latest, place }
}
type Look = Awaited<ReturnType<typeof lookAt>>

type Plan = { kind: 'ganti_file' } | { kind: 'laporan'; returnedOn: string | null; receivedOn: string; lunas: boolean; sisa: number | null }

/**
 * What an upload on `today` does to this entry, or the refusal (every one comes before the file goes to Drive). A Lulus
 * student's file is replaced. A Training student's magang ends as Kembali on `returnedOn` (today when left out), not
 * before its current place began. One back from the tempat magang (Kembali) takes the laporan as it is; a laporan already
 * in keeps the day it came in.
 */
function planOf(l: Look, today: string, returnedOn?: string): Plan {
  const { status } = l.period
  if (status === 'lulus') {
    if (!l.latest?.laporanDriveId) throw notStudying(status)
    if (returnedOn !== undefined) throw returnedOnRefused(l.latest.endedOn)
    return { kind: 'ganti_file' }
  }
  if (status !== 'training' && status !== 'in_house') throw notStudying(status)
  let on: string | null = null
  if (status === 'training') {
    if (!l.latest || l.latest.endedAs) throw magangRequired('Mahasiswa Training ini tidak punya magang yang berjalan, jadi magangnya tidak bisa diakhiri dengan laporan akhir. Data magangnya perlu diperbaiki dulu.')
    on = returnedOn ?? today
    if (l.place?.startedOn && on < l.place.startedOn) throw beforePlaceStart({ name: l.place.name, startedOn: l.place.startedOn }, 'sekarang')
  } else if (l.latest?.endedAs !== 'kembali') throw magangRequired()
  // Refused, not dropped: the day staff typed would otherwise be ignored without a word
  else if (returnedOn !== undefined) throw returnedOnRefused(l.latest.endedOn)
  const lunas = tuitionLunas(l)
  return { kind: 'laporan', returnedOn: on, receivedOn: l.latest?.laporanReceivedOn ?? today, lunas, sisa: lunas ? null : l.outstandingBalance }
}

// The answer for a plan, given the gelombang a Lulus joins (null: waits for the next one)
function outcomeOf(plan: Plan, roundName: string | null): Outcome {
  if (plan.kind === 'ganti_file') return { outcome: 'ganti_file', roundName: null, sisa: null }
  if (!plan.lunas) return { outcome: 'belum_lunas', roundName: null, sisa: plan.sisa }
  return roundName ? { outcome: 'lulus_gelombang', roundName, sisa: null } : { outcome: 'lulus_menunggu', roundName: null, sisa: null }
}

/** What uploading a laporan for this student would do now, read the way the upload reads it (kasir first) */
export async function previewLaporan(studentProfileId: string, now = new Date()): Promise<LaporanPreview> {
  await syncKasir()
  const look = await lookAt(db, studentProfileId)
  const plan = planOf(look, witaDate(now))
  // The rule becoming Lulus follows (becomeLulus)
  const result = outcomeOf(plan, plan.kind === 'laporan' ? (await joinableRound(db, plan.receivedOn))?.name ?? null : null)
  return { ...result, needsReturnDate: look.period.status === 'training', kasirSyncedAt: syncedAt() }
}

/**
 * Unggah laporan akhir: the PDF goes to Google Drive, named "NIM - Nama - D1 FBS - Laporan akhir.pdf", and the magang
 * keeps its Drive id, name and the WITA day it came in. A Training student's magang ends as Kembali on `returnedOn`. Biaya
 * kuliah lunas (read fresh from kasir) makes the student Lulus today; otherwise they stay In house, waiting for Luluskan.
 * A Lulus student's file is replaced. A replaced file goes to the Drive trash once the new one is saved.
 */
export async function uploadLaporan(input: { studentProfileId: string; file: File; returnedOn?: string }, actor: Actor, now = new Date()): Promise<LaporanResult> {
  const { file, studentProfileId: id } = input
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  // A PDF by name and by its first bytes, so a renamed image is refused
  if (!file.name.toLowerCase().endsWith('.pdf') || sniffFileType(bytes.subarray(0, 8)) !== 'pdf') {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Laporan harus berupa file PDF')
  }
  // Before the transaction (it share-locks the student row the sync updates), and before Drive so a refusal leaves no file
  await syncKasir()
  const drive = getDrive()
  const today = witaDate(now)
  // A first look, outside any transaction: every refusal comes before the file goes to Drive, and no lock is held during the upload
  const first = await lookAt(db, id)
  planOf(first, today, input.returnedOn)
  // The program is in the name: someone who continued to another program has two laporan under one NIM
  const uploaded = await drive.upload({ name: `${first.nim} - ${first.name} - ${first.level.toUpperCase()} ${first.jurusanCode} - Laporan akhir.pdf`, bytes, mimeType: 'application/pdf' })
  let saved: { result: Outcome; replaced: string | null }
  try {
    saved = await db.transaction(async (tx) => {
      // The rounds lock first, as in closing a gelombang, so the two can't each wait for what the other holds
      await lockRounds(tx)
      const [entry] = await tx.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
      if (!entry) throw studentNotFound()
      // The payment is the student's, shared by their programs: share-locked after the entry, as updateStudent locks it
      await tx.select({ id: students.id }).from(students).where(eq(students.id, entry.studentId)).for('share')
      // Read again after the locks, so a Kembali, an Urungkan, a status or a payment change that got there first is seen
      const look = await lookAt(tx, id)
      const plan = planOf(look, today, input.returnedOn)
      const m = look.latest!
      const laporan = { laporanDriveId: uploaded.id, laporanName: uploaded.name, updatedAt: new Date() }
      if (plan.kind === 'laporan' && plan.returnedOn) {
        // Kembali on the return day, recorded by this upload: In house from that day, unless Lulus begins on it (ruling R2)
        await tx.update(magang).set({ ...laporan, endedOn: plan.returnedOn, endedAs: 'kembali', endedByLaporan: true, laporanReceivedOn: plan.receivedOn, laporanReceivedAt: now }).where(eq(magang.id, m.id))
        const lulusThatDay = plan.lunas && plan.returnedOn === today
        if (!lulusThatDay) await addPeriod(tx, id, { status: 'in_house', startedOn: plan.returnedOn, magangId: m.id }, today)
        await recordAudit({
          actorId: actor.id, action: 'magang.returned', entityType: 'student', entityId: id,
          before: { status: look.period.status, statusSince: look.period.startedOn },
          after: { status: lulusThatDay ? 'lulus' : 'in_house', statusSince: plan.returnedOn, magang: 'kembali' }, ip: actor.ip,
        }, tx)
      } else {
        // A laporan already in keeps the day and the moment it came in; a Lulus student's new file changes the file only
        await tx.update(magang).set({ ...laporan, ...(plan.kind === 'laporan' && { laporanReceivedOn: plan.receivedOn, laporanReceivedAt: m.laporanReceivedAt ?? now }) }).where(eq(magang.id, m.id))
      }
      // The gelombang comes from becoming Lulus itself, so the answer can't disagree with where the student went
      const lulus = plan.kind === 'laporan' && plan.lunas ? await becomeLulus(tx, id, today, plan.receivedOn, 'unggah', actor) : undefined
      const result = outcomeOf(plan, lulus?.roundName ?? null)
      await recordAudit({
        actorId: actor.id, action: 'magang.laporan_uploaded', entityType: 'student', entityId: id,
        before: m.laporanDriveId ? { laporanDriveId: m.laporanDriveId, laporanName: m.laporanName } : { status: look.period.status },
        after: { laporanDriveId: uploaded.id, laporanName: uploaded.name, laporanReceivedOn: plan.kind === 'laporan' ? plan.receivedOn : m.laporanReceivedOn, outcome: result.outcome },
        ip: actor.ip,
      }, tx)
      return { result, replaced: m.laporanDriveId }
    })
  } catch (err) {
    // Saving failed after the file reached Drive: take it back out, so Drive holds no laporan the system doesn't know
    await drive.trash(uploaded.id).catch((e: unknown) => logger.error({ err: e, driveId: uploaded.id }, 'uploaded laporan not trashed after a failed save'))
    throw mapPgError(err)
  }
  if (saved.replaced) {
    // An error, not a warning: the dialog promised the old file goes to the trash, and nobody else will notice it stayed
    const { replaced } = saved
    await drive.trash(replaced).catch((e: unknown) => logger.error({ err: e, driveId: replaced }, 'replaced laporan not trashed'))
  }
  return { ...saved.result, kasirSyncedAt: syncedAt() }
}

// Why Luluskan leaves this student as they are, or null when it fits: In house with a complete magang and biaya kuliah lunas
function luluskanSkip(r: Named, l: Look): Skip | null {
  const { status } = l.period
  if (status === 'training') return skipOf(r, 'LAPORAN_BELUM_ADA', 'Masih magang. Unggah laporan akhir dulu; tanggal kembalinya ikut dicatat.')
  if (status === 'lulus') return skipOf(r, 'BUKAN_IN_HOUSE', 'Sudah Lulus. Muat ulang daftar Menunggu lunas.')
  if (status === 'naik_program') return skipOf(r, 'BUKAN_IN_HOUSE', 'Sudah Naik program, jadi tidak diluluskan di program ini. Luluskan di data programnya yang baru.')
  if (isAway(status)) return skipOf(r, 'BUKAN_IN_HOUSE', `Statusnya ${STUDENT_STATUS_LABELS[status]}. Ubah statusnya ke In house dulu, lalu luluskan.`)
  if (l.latest?.endedAs !== 'kembali') return skipOf(r, 'LAPORAN_BELUM_ADA', 'Belum menyelesaikan magang. Mulai magang dulu, catat Kembali dari tempat magang, lalu unggah laporan akhirnya.')
  if (!l.latest.laporanDriveId) return skipOf(r, 'LAPORAN_BELUM_ADA', 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu.')
  if (!tuitionLunas(l)) {
    const sisa = l.totalFee === null || l.outstandingBalance === null ? 'Total bayar belum diisi di kasir' : `sisa ${rupiah(l.outstandingBalance)}`
    return skipOf(r, 'BIAYA_KULIAH_BELUM_LUNAS', `Biaya kuliah belum lunas (${sisa}). Luluskan setelah kasir mencatat lunas.`)
  }
  return null
}

export const LuluskanResult = MagangBulkResult.extend({ kasirSyncedAt: KasirSyncedAt }).openapi('LuluskanResult')
export type LuluskanResult = z.infer<typeof LuluskanResult>

/**
 * Luluskan: each student waiting for lunas whose biaya kuliah is lunas now (kasir is read again first) becomes Lulus
 * today and joins wisuda; anyone else is skipped and named. A person presses it, so every Lulus has an actor.
 */
export async function luluskan(target: BulkTarget, actor: Actor, now = new Date()): Promise<LuluskanResult> {
  // Outside the transaction, which share-locks the student rows the sync updates; when kasir can't be reached, the copy decides
  await syncKasir()
  const today = witaDate(now)
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      const rows = await targets(target, tx, true)
      if (rows.length) await tx.select({ id: students.id }).from(students).where(inArray(students.id, rows.map((r) => r.studentId))).orderBy(asc(students.id)).for('share')
      const skipped: Skip[] = []
      const changed: string[] = []
      for (const r of rows) {
        const look = await lookAt(tx, r.id)
        const skip = luluskanSkip(r, look)
        if (skip) {
          skipped.push(skip)
          continue
        }
        await becomeLulus(tx, r.id, today, look.latest!.laporanReceivedOn!, 'luluskan', actor)
        changed.push(r.id)
      }
      return { changed: changed.length, changedIds: changed, skipped, kasirSyncedAt: syncedAt() }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

// supervisorId: an active dosen who takes over the magang the undo reopens, when its own dosen is no longer active (M-11)
export const LaporanUndoBody = z.object({ studentProfileId: z.uuid(), supervisorId: z.uuid().optional() }).strict().openapi('LaporanUndoBody')
// Urungkan lulus never reopens a magang, so it takes no dosen. ids: program entries, one for the student page
export const LulusUndoBody = z.object({ ids: Ids }).strict().openapi('LulusUndoBody')

type UndoRecord = { feePaidAt: Date | null } | undefined

/**
 * Why this Lulus can't be undone, or null: once anything has happened in wisuda, or after it. The first cause found is
 * the one named, with what to do first (G-8).
 */
async function lulusUndoRefusal(tx: DbOrTx, profileId: string, alumniStatus: string | null, record: UndoRecord): Promise<AppError | null> {
  const [attended] = await tx.select({ name: graduationRounds.name }).from(wisudaEntries)
    .innerJoin(graduationRounds, and(eq(graduationRounds.id, wisudaEntries.roundId), isNotNull(graduationRounds.closedAt))).where(eq(wisudaEntries.studentProfileId, profileId)).limit(1)
  if (attended) return new AppError(409, 'UNDO_ATTENDED', `Sudah tercatat di ${attended.name}, yang sudah ditutup. Bila kehadirannya salah, perbaiki lewat Koreksi kehadiran dulu.`)
  // Lanjut program locks this entry too, so the two can't cross
  if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, profileId))).length) {
    return new AppError(409, 'UNDO_LATER_PROGRAM', 'Mahasiswa ini sudah lanjut ke program berikutnya dari kelulusan ini. Urungkan lanjut program dulu, lalu Urungkan lagi.')
  }
  if (alumniStatus) return new AppError(409, 'UNDO_ALUMNI', 'Status alumninya sudah diisi. Hapus status alumni dulu, lalu Urungkan lagi.')
  if (record?.feePaidAt) return new AppError(409, 'UNDO_FEE_PAID', 'Biaya wisudanya sudah ditandai dibayar. Hapus tanda bayar dulu, lalu Urungkan lagi.')
  const [away] = await tx.select({ name: graduationRounds.name }).from(wisudaEntries)
    .innerJoin(graduationRounds, and(eq(graduationRounds.id, wisudaEntries.roundId), isNull(graduationRounds.closedAt)))
    .where(and(eq(wisudaEntries.studentProfileId, profileId), isNotNull(wisudaEntries.tidakIkutReason)))
  if (away) return new AppError(409, 'UNDO_TIDAK_IKUT', `Sedang Tidak ikut di ${away.name}. Pilih Ikutkan gelombang ini dulu, lalu Urungkan lagi.`)
  return null
}

/**
 * The Lulus period goes with the wisuda record and its entry in the open gelombang, when `step` made it (only the latest
 * step is undone, rulings R12 and R15) and nothing depends on them; the period before it is current again
 */
async function removeLulus(tx: DbOrTx, profileId: string, alumniStatus: string | null, step: LulusVia) {
  // Locked, as every wisuda action locks it
  const [record] = await tx.select({ lulusVia: wisudaRecords.lulusVia, feePaidAt: wisudaRecords.feePaidAt })
    .from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId)).for('update')
  if (record && record.lulusVia !== step) throw step === 'unggah' ? useUndoLulus() : useUndoLaporan()
  const refused = await lulusUndoRefusal(tx, profileId, alumniStatus, record)
  if (refused) throw refused
  // Only an open gelombang's entry is left: one in a closed gelombang refused above (UNDO_ATTENDED)
  await tx.delete(wisudaEntries).where(eq(wisudaEntries.studentProfileId, profileId))
  await tx.delete(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId))
  return removeLatestPeriod(tx, profileId)
}

/**
 * The laporan is the In house student's latest step: the current period is the one the magang's end began (the laporan
 * came in on or after that end), or the laporan came in after the current period began (a Cuti and back to In house
 * before it). A period begun after the laporan (Cuti and back) is a later step.
 */
async function laporanIsLatest(tx: DbOrTx, current: Period, magangId: string): Promise<boolean> {
  if (current.magangId === magangId) return true
  // Compared in SQL, so the period's microseconds aren't cut to a JavaScript Date's milliseconds
  const [row] = await tx.select({ latest: sql<boolean>`${statusPeriods.createdAt} <= (select m.laporan_received_at from magang m where m.id = ${magangId})` })
    .from(statusPeriods).where(eq(statusPeriods.id, current.id))
  return row?.latest === true
}

// The rounds lock, then the entry: the order every wisuda write takes
async function lockEntry(tx: DbOrTx, profileId: string) {
  await lockRounds(tx)
  const [entry] = await tx.select({ id: studentProfiles.id, alumniStatus: studentProfiles.alumniStatus }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
  if (!entry) throw studentNotFound()
  return entry
}

/**
 * Urungkan unggah laporan, for a laporan on the wrong student, while the upload is the latest step: the laporan goes (to
 * the Drive trash), with the Lulus it made and its wisuda record, and a magang the upload ended runs again, back to
 * Training from Mulai. The magang reopened is the one the removed period names (status_periods.magang_id). Its dosen
 * pembimbing must still be active; otherwise `supervisorId` takes it over, and without one the undo is refused naming the
 * dosen (M-11), as Urungkan kembali does.
 */
export async function undoLaporan(input: z.infer<typeof LaporanUndoBody>, actor: Actor): Promise<void> {
  let driveId: string
  try {
    driveId = await db.transaction(async (tx) => {
      const entry = await lockEntry(tx, input.studentProfileId)
      // Share-locked like any dosen a magang is put under
      if (input.supervisorId) await assertLecturer(tx, input.supervisorId)
      const look = await lookAt(tx, entry.id)
      const m = look.latest
      if (!m?.laporanDriveId) throw stepChanged()
      let removed: Period | undefined
      let current = look.period
      if (current.status === 'lulus') ({ removed, current } = await removeLulus(tx, entry.id, entry.alumniStatus, 'unggah'))
      else if (current.status !== 'in_house' || !(await laporanIsLatest(tx, current, m.id))) throw laterThanLaporan(current)
      // The upload recorded this magang's Kembali: the In house period that Kembali began goes too
      if (m.endedByLaporan && current.status === 'in_house') {
        if (current.magangId !== m.id) throw stepChanged()
        ;({ removed, current } = await removeLatestPeriod(tx, entry.id))
      }
      await tx.update(magang).set({ laporanDriveId: null, laporanName: null, laporanReceivedOn: null, laporanReceivedAt: null, endedByLaporan: false, updatedAt: new Date() }).where(eq(magang.id, m.id))
      let reopened: { magangId: string; supervisorId: string; replacement?: string } | null = null
      if (current.status === 'training') {
        if (!removed?.magangId) throw new Error(`entry ${entry.id}: the ${STUDENT_STATUS_LABELS[removed?.status ?? 'lulus']} period above Training names no magang to reopen`)
        const [r] = await tx.select({ supervisorId: magang.supervisorId }).from(magang).where(eq(magang.id, removed.magangId))
        reopened = { magangId: removed.magangId, supervisorId: r.supervisorId }
        // Training needs an active dosen pembimbing. assertLecturer share-locks the dosen, so switching them off waits for this or goes first.
        try {
          await assertLecturer(tx, r.supervisorId)
        } catch (err) {
          if (!(err instanceof AppError && err.code === 'NOT_A_LECTURER')) throw err
          if (!input.supervisorId) {
            const [dosen] = await tx.select({ name: users.name }).from(users).where(eq(users.id, r.supervisorId))
            throw new AppError(409, 'PEMBIMBING_TIDAK_AKTIF', `Dosen pembimbingnya, ${dosen.name}, sudah tidak aktif. Pilih dosen pembimbing pengganti, lalu urungkan lagi.`)
          }
          reopened.replacement = input.supervisorId
        }
        await tx.update(magang).set({ endedOn: null, endedAs: null, ...(reopened.replacement && { supervisorId: reopened.replacement }), updatedAt: new Date() }).where(eq(magang.id, reopened.magangId))
      }
      await recordAudit({
        actorId: actor.id, action: 'magang.laporan_undone', entityType: 'student', entityId: entry.id,
        before: { status: look.period.status, laporanDriveId: m.laporanDriveId, laporanName: m.laporanName, laporanReceivedOn: m.laporanReceivedOn, ...(reopened && { supervisorId: reopened.supervisorId }) },
        after: { status: current.status, statusSince: current.startedOn, magangReopened: reopened?.magangId ?? null, ...(reopened?.replacement && { supervisorId: reopened.replacement }) }, ip: actor.ip,
      }, tx)
      return m.laporanDriveId
    })
  } catch (err) {
    throw mapPgError(err)
  }
  // getDrive() throws at once when Drive is not set up; the undo is already saved, so only log
  try {
    await getDrive().trash(driveId)
  } catch (e) {
    logger.error({ err: e, driveId }, 'undone laporan not trashed')
  }
}

/**
 * Urungkan lulus, after a separate Luluskan: the Lulus period and the wisuda record go, and the laporan stays, so the
 * student is back to waiting for Luluskan (Menunggu lunas). A Lulus the upload made is undone with Urungkan unggah
 * laporan instead. Each student is undone or skipped and named with the one cause, so a refusal never stops the others;
 * a refusal is raised before anything is written for that student.
 */
export async function undoLulus(input: z.infer<typeof LulusUndoBody>, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      // The rounds lock, then the entries: the order every wisuda write takes
      await lockRounds(tx)
      const rows = await targets({ ids: input.ids }, tx, true)
      const skipped: Skip[] = []
      const changed: string[] = []
      for (const r of rows) {
        try {
          const was = await currentPeriod(tx, r.id)
          if (was.status !== 'lulus') throw stepChanged()
          const { current } = await removeLulus(tx, r.id, r.alumniStatus, 'luluskan')
          await recordAudit({
            actorId: actor.id, action: 'student.lulus_undone', entityType: 'student', entityId: r.id,
            before: { status: 'lulus', statusSince: was.startedOn }, after: { status: current.status, statusSince: current.startedOn }, ip: actor.ip,
          }, tx)
          changed.push(r.id)
        } catch (err) {
          if (!(err instanceof AppError)) throw err
          skipped.push(skipOf(r, err.code, err.message))
        }
      }
      const found = new Set(rows.map((r) => r.id))
      for (const id of input.ids) if (!found.has(id)) skipped.push({ id, nim: '', name: '', reason: 'TIDAK_DITEMUKAN', message: 'Mahasiswa tidak ditemukan. Muat ulang halaman, lalu coba lagi.' })
      return { changed: changed.length, changedIds: changed, skipped }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
