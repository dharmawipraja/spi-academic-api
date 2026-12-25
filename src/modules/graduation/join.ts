import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { addStep, currentPeriod, removeLatestPeriod } from '../students/periods.ts'
import { studentProfiles } from '../students/schema.ts'
import { currentRound } from './rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from './schema.ts'
import type { LulusVia } from './schema.ts'
import { lulusUndoNameOf } from './words.ts'

/**
 * The open gelombang a Lulus student joins, or undefined to wait for the next one: the final document's day counts (the
 * laporan's, D3's tugas akhir's: latest_magang.final_received_on), on or before the gelombang's Pendaftaran tutup, even
 * when Lulus comes later (the owner, 2026-11-18; SPI 2026-12-01). The upload's preview, becoming
 * Lulus and Ikutkan wisuda lagi all ask here.
 */
export async function joinableRound(tx: DbOrTx, finalReceivedOn: string) {
  const round = await currentRound(tx)
  return round && finalReceivedOn <= round.registrationClosesOn ? round : undefined
}

/**
 * The entry becomes Lulus on `on` (the day Luluskan was pressed, or the upload day when already lunas; never back-dated)
 * and gets its wisuda record, joining the open gelombang its final document's day allows (joinableRound). A Training entry (its
 * laporan came that day) leaves Training with this step, which ends its magang, so that end begins Lulus. `via` is the step that made it
 * Lulus, kept on the record so each Urungkan undoes only its own step. The caller holds the rounds lock and
 * then the entry's row, and has checked that the entry may become Lulus.
 */
export async function becomeLulus(tx: DbOrTx, profileId: string, on: string, finalReceivedOn: string, via: LulusVia, actor: Actor): Promise<{ roundName: string | null }> {
  const was = await currentPeriod(tx, profileId)
  // `on` is the caller's today, so a fixed day a test gives isn't refused as one after the real today
  await addStep(tx, profileId, { status: 'lulus', startedOn: on, actor }, on)
  const joined = await joinableRound(tx, finalReceivedOn)
  await tx.insert(wisudaRecords).values({ studentProfileId: profileId, lulusVia: via })
  // A JavaScript moment, as every wisuda moment is, so an Urungkan that puts it back from the audit row matches to the millisecond
  if (joined) await tx.insert(wisudaEntries).values({ roundId: joined.id, studentProfileId: profileId, joinedAt: new Date() })
  await recordAudit({
    actorId: actor.id, action: 'student.lulus', entityType: 'student', entityId: profileId,
    before: { status: was.status, statusSince: was.startedOn }, after: { status: 'lulus', statusSince: on, roundId: joined?.id ?? null, via }, ip: actor.ip,
  }, tx)
  return { roundName: joined?.name ?? null }
}

/** The Urungkan that takes back this entry's Lulus: the step that made it */
export async function lulusUndoName(tx: DbOrTx, profileId: string): Promise<string> {
  const [r] = await tx.select({ via: wisudaRecords.lulusVia }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId))
  return lulusUndoNameOf(r?.via)
}

const useUndoLaporan = () => new AppError(409, 'USE_URUNGKAN_LAPORAN', 'Lulus ini tercatat bersama unggah laporan akhir. Pakai Urungkan unggah laporan.')
const useUndoLulus = () => new AppError(409, 'USE_URUNGKAN_LULUS', 'Urungkan lulus dulu, lalu urungkan laporannya.')

type UndoRecord = { feePaidAt: Date | null } | undefined

/**
 * Why this Lulus can't be undone, or null: once anything has happened in wisuda, or after it. The first cause found is
 * the one named, with what to do first.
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
  // A transkrip download gave a No Sertifikat for good (owner, 2026-12-08), so the entry stays Lulus until Tarik kembali
  // nomor takes it back. The caller holds the entry's row, as the download does, so one of them waits for the other.
  const [given] = await tx.select({ n: studentProfiles.certificateNumber, label: studentProfiles.certificateLabel }).from(studentProfiles).where(eq(studentProfiles.id, profileId))
  if (given?.n != null) return new AppError(409, 'UNDO_NOMOR_SERTIFIKAT', `No Sertifikat ${given.label ?? given.n} sudah diberikan saat transkripnya diunduh. Minta Admin Sistem menarik nomor itu lewat Tarik kembali nomor di Pengaturan dokumen dulu, lalu Urungkan lagi.`)
  return null
}

/**
 * Takes back the Lulus `step` made, the other half of becomeLulus: the Lulus period goes with the wisuda record and its
 * entry in the open gelombang (only the latest step is undone) when nothing depends on them, and the
 * period before it is current again. The caller holds the rounds lock and then the entry's row, as for becomeLulus, and
 * keeps `wisudaRecordId` in the `before` of its audit row: the audit rows of the wisuda steps are about that record, and
 * once it is gone only this says whose they are (audit/wisuda-records.ts).
 */
export async function removeLulus(tx: DbOrTx, profileId: string, alumniStatus: string | null, step: LulusVia, actor: Actor) {
  // Locked, as every wisuda action locks it
  const [record] = await tx.select({ id: wisudaRecords.id, lulusVia: wisudaRecords.lulusVia, feePaidAt: wisudaRecords.feePaidAt })
    .from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId)).for('update')
  if (record && record.lulusVia !== step) throw step === 'unggah' ? useUndoLulus() : useUndoLaporan()
  const refused = await lulusUndoRefusal(tx, profileId, alumniStatus, record)
  if (refused) throw refused
  // Only an open gelombang's entry is left: one in a closed gelombang refused above (UNDO_ATTENDED)
  await tx.delete(wisudaEntries).where(eq(wisudaEntries.studentProfileId, profileId))
  await tx.delete(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId))
  return { ...(await removeLatestPeriod(tx, profileId, actor)), wisudaRecordId: record?.id }
}
