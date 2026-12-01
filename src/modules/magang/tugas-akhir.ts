import { eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { getDrive, keepInDrive } from '../../lib/google-drive.ts'
import { logger } from '../../lib/logger.ts'
import { witaDate } from '../../lib/time.ts'
import { hasTugasAkhir } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { pdfBytes } from '../files/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { jurusan } from '../jurusan/schema.ts'
import { currentPeriod } from '../students/periods.ts'
import { STUDENT_STATUS_LABELS, studentProfiles, students } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, mapPgError, tugasAkhirOf } from '../students/service.ts'
import type { TugasAkhir } from '../students/service.ts'
import { lockEntry } from './laporan.ts'
import type { LaporanResult } from './laporan.ts'
import { DosenNilaiBody, Score, applyNilai, countedMagang, nilaiOf, passed } from './nilai.ts'
import type { Nilai } from './nilai.ts'
import { tugasAkhir } from './schema.ts'

// D3's tugas akhir (SPI 2026-12-01): after the magang's ujian laporan passed, Staf Akademik uploads the document to Drive,
// picks the dosen penguji tugas akhir, who gives the nilai tugas akhir (passed above 0). Luluskan reads it (Task 5).

export const TugasAkhirUndoBody = z.object({ studentProfileId: z.uuid() }).strict().openapi('TugasAkhirUndoBody')
// Only the fields sent change; null clears one. examinerId: an active dosen, the dosen penguji tugas akhir
export const TugasAkhirNilaiBody = z.object({
  studentProfileId: z.uuid(),
  examinerId: z.uuid().nullable().optional(),
  score: Score.nullable().optional(),
}).strict().openapi('TugasAkhirNilaiBody')

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const conflict = (code: string, message: string) => new AppError(409, code, message)
const noTugasAkhir = (level: Level) => conflict('TUGAS_AKHIR_TIDAK_ADA', `Program ${level.toUpperCase()} tidak punya tugas akhir.`)
const notYet = () => conflict('TUGAS_AKHIR_BELUM_ADA', 'Tugas akhirnya belum diunggah. Unggah tugas akhir dulu.')
const notStudying = (status: StudentStatus) => conflict('NOT_STUDYING', status === 'lulus'
  ? 'Sudah Lulus, jadi tugas akhirnya hanya bisa diganti filenya. Urungkan lulus dulu bila Lulus-nya salah.'
  : status === 'naik_program'
    ? 'Data program ini sudah Naik program. Unggah tugas akhir di data programnya yang baru.'
    : `Statusnya ${STUDENT_STATUS_LABELS[status]}. Ubah statusnya ke In house dulu, lalu unggah tugas akhir.`)
const score = (v: string | null): number | null => (v === null ? null : Number(v))

/** The entry as the tugas akhir rules read it: who it is, its current period and its tugas akhir row (null when none) */
async function lookAt(tx: DbOrTx, profileId: string) {
  const [row] = await tx
    .select({ nim: students.nim, name: users.name, level: studentProfiles.level, jurusanCode: jurusan.code })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(eq(studentProfiles.id, profileId))
  if (!row) throw studentNotFound()
  const [ta] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, profileId))
  return { ...row, period: await currentPeriod(tx, profileId), ta: ta ?? null }
}
type Look = Awaited<ReturnType<typeof lookAt>>

/**
 * What an upload does now, or the refusal: a D3 In house whose counted magang (own or carried from D2) is back with its
 * laporan, a passed nilai magang and a passed nilai ujian laporan magang gets the document, or a new file for one already
 * in. A Lulus student's file can only be replaced.
 */
async function outcomeOf(tx: DbOrTx, profileId: string, l: Look): Promise<LaporanResult['outcome']> {
  if (!hasTugasAkhir(l.level)) throw noTugasAkhir(l.level)
  const { status } = l.period
  if (status === 'lulus' && l.ta?.driveId) return 'ganti_file'
  if (status !== 'in_house') throw notStudying(status)
  const m = await countedMagang(tx, profileId)
  if (!(m?.endedAs === 'kembali' && m.laporanDriveId && passed(score(m.magangScore)) && passed(score(m.ujianLaporanScore)))) {
    throw conflict('MAGANG_BELUM_LULUS', 'Magangnya belum lulus. Tugas akhir diunggah setelah laporan akhir diterima dan nilai magang serta nilai ujian laporan magangnya lulus (lebih dari 0).')
  }
  return l.ta?.driveId ? 'ganti_file' : 'diterima'
}

/**
 * Unggah tugas akhir: the PDF goes to Google Drive beside the laporan, named "NIM - Nama - D3 FBS - Tugas akhir.pdf", and
 * the entry keeps its Drive id, name and the WITA day and moment it came in. Uploading again replaces the file and keeps
 * the first day; the replaced file goes to the Drive trash once the new one is saved.
 */
export async function uploadTugasAkhir(input: { studentProfileId: string; file: File }, actor: Actor, now = new Date()): Promise<LaporanResult> {
  const id = input.studentProfileId
  const bytes = await pdfBytes(input.file, 'Tugas akhir')
  const drive = getDrive()
  // Every refusal before the file goes to Drive, with no lock held during the upload
  const first = await lookAt(db, id)
  await outcomeOf(db, id, first)
  const uploaded = await drive.upload({ name: `${first.nim} - ${first.name} - ${first.level.toUpperCase()} ${first.jurusanCode} - Tugas akhir.pdf`, bytes, mimeType: 'application/pdf' })
  return keepInDrive(drive, uploaded, 'tugas akhir', () => db.transaction(async (tx) => {
    await lockEntry(tx, id)
    const l = await lookAt(tx, id)
    const outcome = await outcomeOf(tx, id, l)
    const document = { driveId: uploaded.id, name: uploaded.name, receivedOn: l.ta?.receivedOn ?? witaDate(now), receivedAt: l.ta?.receivedAt ?? now }
    await tx.insert(tugasAkhir).values({ studentProfileId: id, ...document })
      .onConflictDoUpdate({ target: tugasAkhir.studentProfileId, set: { ...document, updatedAt: now } })
    await recordAudit({
      actorId: actor.id, action: 'tugas_akhir.uploaded', entityType: 'student', entityId: id,
      before: l.ta?.driveId ? { driveId: l.ta.driveId, name: l.ta.name } : null,
      after: { driveId: uploaded.id, name: uploaded.name, receivedOn: document.receivedOn, outcome }, ip: actor.ip,
    }, tx)
    return { result: { outcome }, replaced: l.ta?.driveId ?? null }
  }).catch((err: unknown) => { throw mapPgError(err) }))
}

/**
 * Urungkan unggah tugas akhir, for a document on the wrong student: In house only, and refused while a nilai tugas akhir
 * is given (emptied first, by hand, so none is lost without a word). The document goes to the Drive trash; the penguji
 * stays, and a row with nothing left goes.
 */
export async function undoTugasAkhir(input: z.infer<typeof TugasAkhirUndoBody>, actor: Actor): Promise<void> {
  const id = input.studentProfileId
  let driveId: string
  try {
    driveId = await db.transaction(async (tx) => {
      await lockEntry(tx, id)
      const { ta, period } = await lookAt(tx, id)
      if (!ta?.driveId) throw notYet()
      if (period.status !== 'in_house') throw notStudying(period.status)
      if (ta.score !== null) throw conflict('NILAI_ADA', 'Nilai tugas akhirnya sudah diisi. Kosongkan nilainya dulu, lalu urungkan unggah tugas akhir.')
      if (ta.examinerId) await tx.update(tugasAkhir).set({ driveId: null, name: null, receivedOn: null, receivedAt: null, updatedAt: new Date() }).where(eq(tugasAkhir.id, ta.id))
      else await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, ta.id))
      await recordAudit({
        actorId: actor.id, action: 'tugas_akhir.undone', entityType: 'student', entityId: id,
        before: { driveId: ta.driveId, name: ta.name, receivedOn: ta.receivedOn }, after: { driveId: null }, ip: actor.ip,
      }, tx)
      return ta.driveId
    })
  } catch (err) {
    throw mapPgError(err)
  }
  // The undo is saved already, so a failed trash is only logged
  try {
    await getDrive().trash(driveId)
  } catch (e) {
    logger.error({ err: e, driveId }, 'undone tugas akhir not trashed')
  }
}

/**
 * One entry's dosen penguji tugas akhir and nilai tugas akhir inside the caller's transaction, which holds the rounds lock;
 * every refusal comes before a write. The nilai needs the document and a penguji. Locked once Lulus or Naik program. With
 * `dosenId` only the nilai of the penguji tugas akhir of a document in; anything else is not found.
 */
export async function applyTugasAkhirNilai(tx: DbOrTx, input: z.infer<typeof TugasAkhirNilaiBody>, actor: Actor, dosenId?: string): Promise<void> {
  const id = input.studentProfileId
  const [entry] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
  if (!entry) throw studentNotFound()
  const l = await lookAt(tx, id)
  if (dosenId && !(l.ta?.driveId && l.ta.examinerId === dosenId && input.examinerId === undefined)) throw studentNotFound()
  if (!hasTugasAkhir(l.level)) throw noTugasAkhir(l.level)
  if (l.period.status === 'lulus') throw conflict('NILAI_TERKUNCI', 'Sudah Lulus, jadi nilai tugas akhir dan dosen pengujinya tidak diubah lagi. Urungkan lulus dulu bila salah.')
  if (l.period.status === 'naik_program') throw conflict('NILAI_TERKUNCI', 'Sudah Naik program. Isi nilai di data programnya yang baru.')
  if (input.examinerId) await assertLecturer(tx, input.examinerId)

  const before = { examinerId: l.ta?.examinerId ?? null, score: score(l.ta?.score ?? null) }
  const wanted = {
    examinerId: input.examinerId === undefined ? before.examinerId : input.examinerId,
    score: input.score === undefined ? before.score : input.score,
  }
  if (wanted.score !== null && !l.ta?.driveId) throw conflict('TUGAS_AKHIR_BELUM_ADA', 'Tugas akhirnya belum diunggah. Unggah tugas akhir dulu, lalu isi nilainya.')
  if (wanted.score !== null && !wanted.examinerId) throw conflict('PENGUJI_BELUM_ADA', 'Pilih dosen penguji tugas akhir dulu, lalu isi nilai tugas akhir.')
  const keys = (Object.keys(wanted) as (keyof typeof wanted)[]).filter((k) => wanted[k] !== before[k])
  if (!keys.length) return
  const now = new Date()
  // Who entered the nilai and when: kept while it stays, cleared with it
  const values = {
    examinerId: wanted.examinerId, score: wanted.score?.toString() ?? null, updatedAt: now,
    ...(keys.includes('score') && { scoredById: wanted.score === null ? null : actor.id, scoredAt: wanted.score === null ? null : now }),
  }
  // Not an upsert: Postgres checks the row it would insert first, and a score without a document fails that check.
  // The entry lock keeps the row from coming or going in between.
  if (!l.ta) await tx.insert(tugasAkhir).values({ studentProfileId: id, ...values })
  else if (!l.ta.driveId && wanted.examinerId === null) await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, l.ta.id))
  else await tx.update(tugasAkhir).set(values).where(eq(tugasAkhir.id, l.ta.id))
  await recordAudit({
    actorId: actor.id, action: 'tugas_akhir.nilai_saved', entityType: 'student', entityId: id,
    before: Object.fromEntries(keys.map((k) => [k, before[k]])), after: Object.fromEntries(keys.map((k) => [k, wanted[k]])), ip: actor.ip,
  }, tx)
}

/** Simpan dosen penguji tugas akhir and nilai tugas akhir (Staf Akademik) */
export async function saveTugasAkhirNilai(input: z.infer<typeof TugasAkhirNilaiBody>, actor: Actor): Promise<TugasAkhir> {
  try {
    return await db.transaction(async (tx) => {
      // The rounds lock, then the entry: the order Luluskan and every wisuda write take
      await lockRounds(tx)
      await applyTugasAkhirNilai(tx, input, actor)
      return tugasAkhirOf(tx, input.studentProfileId)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * A dosen's own nilai from the dosen Nilai page, all in one transaction: the nilai tugas akhir as its penguji, the nilai
 * magang and nilai ujian laporan magang as nilai.ts applyNilai allows. Answers the counted magang's nilai.
 */
export async function saveDosenNilai(input: z.infer<typeof DosenNilaiBody>, actor: Actor, dosenId: string): Promise<Nilai> {
  const { tugasAkhirScore, ...magangPart } = input
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      if (tugasAkhirScore !== undefined) await applyTugasAkhirNilai(tx, { studentProfileId: input.studentProfileId, score: tugasAkhirScore }, actor, dosenId)
      if (tugasAkhirScore === undefined || magangPart.magangScore !== undefined || magangPart.ujianLaporanScore !== undefined) return applyNilai(tx, magangPart, actor, dosenId)
      return nilaiOf(tx, input.studentProfileId)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
