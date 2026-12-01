import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import { AppError } from '../../lib/errors.ts'
import { getDrive } from '../../lib/google-drive.ts'
import type { Drive, DriveFile } from '../../lib/google-drive.ts'
import { logger } from '../../lib/logger.ts'
import { skipOf } from '../../lib/skip.ts'
import type { Named, Skip } from '../../lib/skip.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import { hasTugasAkhir } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { MAX_FILE_BYTES, sniffFileType } from '../files/service.ts'
import { becomeLulus, removeLulus } from '../graduation/join.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { rupiah, tuitionLunas } from '../graduation/words.ts'
import { jurusan } from '../jurusan/schema.ts'
import { kasirSyncedAt, syncKasir } from '../kasir/service.ts'
import { partners } from '../partners/schema.ts'
import { Ids, targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { hasLaterEntry } from '../students/filter.ts'
import { addStep, currentPeriod, removeLatestPeriod } from '../students/periods.ts'
import type { Period } from '../students/periods.ts'
import { STUDENT_STATUS_LABELS, cohortMemberships, statusPeriods, studentProfiles, students } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, beforePlaceStart, isAway, mapPgError } from '../students/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courseGaps, missingKurikulumSemesters } from '../offerings/nilai-math.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { latestMagang, magang, magangPlaces, tugasAkhir } from './schema.ts'
import { countedMagang, passed } from './nilai.ts'
import { MagangBulkResult } from './service.ts'

// What the upload does: the laporan is received (it waits for its nilai and Luluskan; since 2026-11-28 the upload never
// makes Lulus, owner), or a laporan already in is replaced (a revised one, or a Lulus student's file)
export const LaporanOutcome = z.enum(['diterima', 'ganti_file']).openapi('LaporanOutcome')
// kasirSyncedAt: when the figures Luluskan used last came from kasir (null until the first sync since the API started);
// kasir down means the stored copy decided.
const KasirSyncedAt = z.string().nullable()
export const LaporanResult = z.object({ outcome: LaporanOutcome }).openapi('LaporanResult')
export type LaporanResult = z.infer<typeof LaporanResult>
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
// A status step after the laporan: Naik program can be undone first; any other is a later step, so the laporan stays
const laterThanLaporan = (p: Period) => p.status === 'naik_program'
  ? new AppError(409, 'LANGKAH_BERUBAH', `Sudah Naik program${p.startedOn ? ` sejak ${formatTanggal(p.startedOn)}` : ''}. Urungkan lanjut program dulu, lalu urungkan laporannya.`)
  : new AppError(409, 'LANGKAH_BERUBAH', `Statusnya ${STUDENT_STATUS_LABELS[p.status]}${p.startedOn ? ` sejak ${formatTanggal(p.startedOn)}` : ''}, setelah laporan ini diterima, jadi unggahannya tidak bisa diurungkan. Bila filenya salah, unggah yang benar${p.status === 'in_house' ? '' : ' setelah ia kembali In house'} untuk menggantinya.`)
// Tanggal kembali is the Training student's Kembali; anyone else's is recorded already, or never was
const returnedOnRefused = (endedOn: string | null | undefined) => new AppError(400, 'TANGGAL_KEMBALI_BUKAN_TRAINING', endedOn
  ? `Kembali dari tempat magangnya sudah tercatat ${formatTanggal(endedOn)}. Kosongkan Tanggal kembali, lalu unggah lagi.`
  : 'Tanggal kembali hanya untuk mahasiswa yang sedang magang. Kosongkan Tanggal kembali, lalu unggah lagi.')
const syncedAt = () => kasirSyncedAt()?.toISOString() ?? null

/**
 * The entry as the laporan rules read it: its current period, payment and counted magang (countedMagang: its own latest,
 * or after Naik program from D2 to D3 the D2 entry's) with its current place.
 */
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
  const latest = (await countedMagang(tx, profileId)) ?? undefined
  const [place] = latest
    ? await tx.select({ name: partners.name, startedOn: magangPlaces.startedOn }).from(magangPlaces).innerJoin(partners, eq(partners.id, magangPlaces.partnerId))
      .where(eq(magangPlaces.magangId, latest.id)).orderBy(sql`${magangPlaces.startedOn} desc nulls last`).limit(1)
    : []
  return { ...row, period, latest, place }
}
type Look = Awaited<ReturnType<typeof lookAt>>

// A magang carried from the earlier entry is that entry's too: once it is Lulus, it graduated on this laporan (as applyNilai
// locks its nilai). The earlier entry is locked after this one, the order applyNilai takes.
async function assertCarriedOpen(tx: DbOrTx, profileId: string, l: Look) {
  if (!l.latest || l.latest.studentProfileId === profileId) return
  const [owner] = await tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, l.latest.studentProfileId)).for('no key update')
  if ((await currentPeriod(tx, l.latest.studentProfileId)).status !== 'lulus') return
  const level = owner.level.toUpperCase()
  throw new AppError(409, 'LAPORAN_TERKUNCI', `Laporan akhir ini milik program ${level} yang sudah Lulus, jadi tidak diubah lewat program ini. Bila filenya salah, ganti di data program ${level}.`)
}

type Plan = { kind: 'ganti_file' } | { kind: 'laporan'; returnedOn: string | null; receivedOn: string }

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
    if (!l.latest || l.latest.endedAs) throw magangRequired('Mahasiswa berstatus Magang ini tidak punya magang yang berjalan, jadi magangnya tidak bisa diakhiri dengan laporan akhir. Data magangnya perlu diperbaiki dulu.')
    on = returnedOn ?? today
    if (l.place?.startedOn && on < l.place.startedOn) throw beforePlaceStart({ name: l.place.name, startedOn: l.place.startedOn }, 'sekarang')
  } else if (l.latest?.endedAs !== 'kembali') throw magangRequired()
  // Refused, not dropped: the day staff typed would otherwise be ignored without a word
  else if (returnedOn !== undefined) throw returnedOnRefused(l.latest.endedOn)
  return { kind: 'laporan', returnedOn: on, receivedOn: l.latest?.laporanReceivedOn ?? today }
}

const outcomeOf = (plan: Plan, l: Look): LaporanResult['outcome'] => (plan.kind === 'ganti_file' || l.latest?.laporanDriveId ? 'ganti_file' : 'diterima')

/** What uploading a laporan for this student would do now, or the refusal */
export async function previewLaporan(studentProfileId: string, now = new Date()): Promise<LaporanPreview> {
  const look = await lookAt(db, studentProfileId)
  await assertCarriedOpen(db, studentProfileId, look)
  const plan = planOf(look, witaDate(now))
  return { outcome: outcomeOf(plan, look), needsReturnDate: look.period.status === 'training' }
}

/**
 * Unggah laporan akhir: the PDF goes to Google Drive, named "NIM - Nama - D1 FBS - Laporan akhir.pdf", and the magang
 * keeps its Drive id, name and the WITA day it came in. A Training student's magang ends as Kembali on `returnedOn`. The
 * student stays In house, waiting for the nilai and Luluskan. A laporan already in (a revised one after its ujian laporan
 * failed) or a Lulus student's is replaced. A replaced file goes to the Drive trash once the new one is saved.
 */
export async function uploadLaporan(input: { studentProfileId: string; file: File; returnedOn?: string }, actor: Actor, now = new Date()): Promise<LaporanResult> {
  const { file, studentProfileId: id } = input
  const bytes = await pdfBytes(file, 'Laporan')
  const drive = getDrive()
  const today = witaDate(now)
  // A first look, outside any transaction: every refusal comes before the file goes to Drive, and no lock is held during the upload
  const first = await lookAt(db, id)
  await assertCarriedOpen(db, id, first)
  planOf(first, today, input.returnedOn)
  // The program is in the name: someone who continued to another program has two laporan under one NIM
  const uploaded = await drive.upload({ name: `${first.nim} - ${first.name} - ${first.level.toUpperCase()} ${first.jurusanCode} - Laporan akhir.pdf`, bytes, mimeType: 'application/pdf' })
  return keepInDrive(drive, uploaded, 'laporan', () => db.transaction(async (tx) => {
    // The rounds lock first, as in closing a gelombang and Simpan nilai, so none can each wait for what the other holds
    await lockRounds(tx)
    const [entry] = await tx.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
    if (!entry) throw studentNotFound()
    // Read again after the locks, so a Kembali, an Urungkan or a status change that got there first is seen
    const look = await lookAt(tx, id)
    await assertCarriedOpen(tx, id, look)
    const plan = planOf(look, today, input.returnedOn)
    const m = look.latest!
    const laporan = { laporanDriveId: uploaded.id, laporanName: uploaded.name, updatedAt: new Date() }
    if (plan.kind === 'laporan' && plan.returnedOn) {
      // Kembali on the return day, recorded by this upload: In house from that day
      await recordAudit({
        actorId: actor.id, action: 'magang.returned', entityType: 'student', entityId: id,
        before: { status: look.period.status, statusSince: look.period.startedOn },
        after: { status: 'in_house', statusSince: plan.returnedOn, magang: 'kembali' }, ip: actor.ip,
      }, tx)
      // The step ends the magang as Kembali, and only then may it hold a laporan (magang_laporan_kembali)
      await addStep(tx, id, { status: 'in_house', startedOn: plan.returnedOn, actor }, today)
      await tx.update(magang).set({ ...laporan, endedByLaporan: true, laporanReceivedOn: plan.receivedOn, laporanReceivedAt: now }).where(eq(magang.id, m.id))
    } else {
      // A laporan already in keeps the day and the moment it came in; a Lulus student's new file changes the file only
      await tx.update(magang).set({ ...laporan, ...(plan.kind === 'laporan' && { laporanReceivedOn: plan.receivedOn, laporanReceivedAt: m.laporanReceivedAt ?? now }) }).where(eq(magang.id, m.id))
    }
    const result: LaporanResult = { outcome: outcomeOf(plan, look) }
    await recordAudit({
      actorId: actor.id, action: 'magang.laporan_uploaded', entityType: 'student', entityId: id,
      before: m.laporanDriveId ? { laporanDriveId: m.laporanDriveId, laporanName: m.laporanName } : { status: look.period.status },
      after: { laporanDriveId: uploaded.id, laporanName: uploaded.name, laporanReceivedOn: plan.kind === 'laporan' ? plan.receivedOn : m.laporanReceivedOn, outcome: result.outcome },
      ip: actor.ip,
    }, tx)
    return { result, replaced: m.laporanDriveId }
  }))
}

/** The upload's bytes, once it is a PDF of at most 10 MB by its name and by its first bytes, so a renamed image is refused */
export async function pdfBytes(file: File, what: string): Promise<Uint8Array> {
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (!file.name.toLowerCase().endsWith('.pdf') || sniffFileType(bytes.subarray(0, 8)) !== 'pdf') {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', `${what} harus berupa file PDF`)
  }
  return bytes
}

/**
 * `uploaded` is in Drive already, sent outside any transaction; `save` records it in one and names the file it replaced.
 * A failed save takes the new file back out, so Drive holds no file the system doesn't know; the replaced one goes to the
 * trash once the save committed. `what` names the file in the log.
 */
export async function keepInDrive<T>(drive: Drive, uploaded: DriveFile, what: string, save: () => Promise<{ result: T; replaced: string | null }>): Promise<T> {
  let saved: { result: T; replaced: string | null }
  try {
    saved = await save()
  } catch (err) {
    await drive.trash(uploaded.id).catch((e: unknown) => logger.error({ err: e, driveId: uploaded.id }, `uploaded ${what} not trashed after a failed save`))
    throw mapPgError(err)
  }
  if (saved.replaced) {
    // An error, not a warning: the dialog promised the old file goes to the trash, and nobody else will notice it stayed
    const { replaced } = saved
    await drive.trash(replaced).catch((e: unknown) => logger.error({ err: e, driveId: replaced }, `replaced ${what} not trashed`))
  }
  return saved.result
}

type Checks = { ta: typeof tugasAkhir.$inferSelect | null; kurikulum: number[]; gaps: Awaited<ReturnType<typeof courseGaps>> }
// "2", "2 dan 5", "2, 3 dan 5"
const listed = (n: number[]) => (n.length < 2 ? String(n[0]) : `${n.slice(0, -1).join(', ')} dan ${n.at(-1)}`)

// Why Luluskan leaves this student as they are, or null when it fits: In house with a complete counted magang, both nilai
// passed, for D3 the tugas akhir with a passed nilai (`ta`), a kelas kuliah in every kurikulum semester from the first one
// taken (`kurikulum`: missingKurikulumSemesters), a passed final in every mata kuliah taken (`gaps`: courseGaps) and biaya
// kuliah lunas
function luluskanSkip(r: Named, l: Look, { ta, kurikulum, gaps }: Checks): Skip | null {
  const { status } = l.period
  if (status === 'training') return skipOf(r, 'LAPORAN_BELUM_ADA', 'Masih magang. Unggah laporan akhir dulu; tanggal kembalinya ikut dicatat.')
  if (status === 'lulus') return skipOf(r, 'BUKAN_IN_HOUSE', 'Sudah Lulus. Muat ulang daftar Laporan diterima.')
  if (status === 'naik_program') return skipOf(r, 'BUKAN_IN_HOUSE', 'Sudah Naik program, jadi tidak diluluskan di program ini. Luluskan di data programnya yang baru.')
  if (isAway(status)) return skipOf(r, 'BUKAN_IN_HOUSE', `Statusnya ${STUDENT_STATUS_LABELS[status]}. Ubah statusnya ke In house dulu, lalu luluskan.`)
  if (l.latest?.endedAs !== 'kembali') return skipOf(r, 'LAPORAN_BELUM_ADA', 'Belum menyelesaikan magang. Mulai magang dulu, catat Kembali dari tempat magang, lalu unggah laporan akhirnya.')
  if (!l.latest.laporanDriveId) return skipOf(r, 'LAPORAN_BELUM_ADA', 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu.')
  const magangScore = l.latest.magangScore === null ? null : Number(l.latest.magangScore)
  const ujianLaporanScore = l.latest.ujianLaporanScore === null ? null : Number(l.latest.ujianLaporanScore)
  if (magangScore === null) return skipOf(r, 'NILAI_BELUM_ADA', 'Nilai magangnya belum diisi. Isi nilainya dulu, lalu luluskan.')
  if (!passed(magangScore)) return skipOf(r, 'NILAI_TIDAK_LULUS', `Nilai magangnya ${magangScore}, jadi tidak lulus. Ia mengulang magang: mulai magang lagi.`)
  if (ujianLaporanScore === null) return skipOf(r, 'NILAI_BELUM_ADA', 'Nilai ujian laporan magangnya belum diisi. Isi nilainya dulu, lalu luluskan.')
  if (!passed(ujianLaporanScore)) return skipOf(r, 'NILAI_TIDAK_LULUS', `Nilai ujian laporan magangnya ${ujianLaporanScore}, jadi tidak lulus. Unggah laporan yang sudah diperbaiki, lalu isi nilai ujiannya yang baru.`)
  if (hasTugasAkhir(l.level)) {
    if (!ta?.driveId) return skipOf(r, 'TUGAS_AKHIR_BELUM_ADA', 'Tugas akhirnya belum diterima. Unggah tugas akhir dulu, lalu luluskan.')
    const taScore = ta.score === null ? null : Number(ta.score)
    if (taScore === null) return skipOf(r, 'NILAI_BELUM_ADA', 'Nilai tugas akhirnya belum diisi. Isi nilainya dulu, lalu luluskan.')
    if (!passed(taScore)) return skipOf(r, 'NILAI_TIDAK_LULUS', `Nilai tugas akhirnya ${taScore}, jadi tidak lulus. Unggah tugas akhir yang sudah diperbaiki, lalu isi nilainya yang baru.`)
  }
  if (kurikulum.length) {
    return skipOf(r, 'KURIKULUM_BELUM_SELESAI', `Belum mengikuti perkuliahan semester ${listed(kurikulum)} (kurikulum ${l.level.toUpperCase()} ${l.jurusanCode}). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.`)
  }
  if (gaps.length) {
    const named = gaps.slice(0, 5).map((g) => `${g.code} ${g.name} (${g.final === null ? 'belum lengkap' : g.final})`).join(', ')
    const more = gaps.length > 5 ? ` dan ${gaps.length - 5} lainnya` : ''
    return skipOf(r, 'NILAI_MATA_KULIAH', `Nilai mata kuliah belum lengkap atau tidak lulus: ${named}${more}. Isi atau perbaiki nilainya dulu, lalu luluskan.`)
  }
  if (!tuitionLunas(l)) {
    const sisa = l.totalFee === null || l.outstandingBalance === null ? 'Total bayar belum diisi di kasir' : `sisa ${rupiah(l.outstandingBalance)}`
    return skipOf(r, 'BIAYA_KULIAH_BELUM_LUNAS', `Biaya kuliah belum lunas (${sisa}). Luluskan setelah kasir mencatat lunas.`)
  }
  return null
}

/**
 * Buat kelas kuliah (kelas rows FOR UPDATE) and Pulihkan (the class row FOR UPDATE) add counted rows without the student's
 * row lock. These key-share locks make them wait for Luluskan, or Luluskan for them, so no row lands between the mata
 * kuliah check and Lulus: the kelas the entries are in, and the cancelled classes of the entries and their earlier ones.
 * Each in id order, all at once, after the student rows, as a kelas move takes them (student, then kelas); neither writer
 * waits for a student row while holding its own, so no cycle.
 */
async function lockClassWriters(tx: DbOrTx, profileIds: string[]) {
  const ids = sql.join(profileIds.map((id) => sql`${id}::uuid`), sql`, `)
  await tx.execute(sql`select c.id from ${cohorts} c where c.id in (
    select m.cohort_id from ${cohortMemberships} m where m.student_profile_id in (${ids}) and m.ended_at is null) order by c.id for key share`)
  await tx.execute(sql`with recursive chain(id) as (
      select p.id from ${studentProfiles} p where p.id in (${ids})
      union select p.previous_profile_id from ${studentProfiles} p join chain on p.id = chain.id where p.previous_profile_id is not null)
    select o.id from ${classOfferings} o where o.id in (
      select e.offering_id from ${enrollments} e where e.student_profile_id in (select id from chain) and e.left_reason = 'cancelled') order by o.id for key share`)
}

export const LuluskanResult = MagangBulkResult.extend({ kasirSyncedAt: KasirSyncedAt }).openapi('LuluskanResult')
export type LuluskanResult = z.infer<typeof LuluskanResult>

/**
 * Luluskan, the only way to Lulus: each student back from magang with the laporan in, both nilai passed, for D3 the
 * tugas akhir passed, a kelas kuliah in every kurikulum semester, every mata kuliah taken passed, and biaya kuliah lunas
 * now (kasir is read again first) becomes Lulus today and joins wisuda by its final document's day (the tugas akhir's for
 * D3); anyone else is skipped and named with what is missing. A person presses it, so every Lulus has an actor.
 */
export async function luluskan(target: BulkTarget, actor: Actor, now = new Date()): Promise<LuluskanResult> {
  // Outside the transaction, which share-locks the student rows the sync updates; when kasir can't be reached, the copy decides
  await syncKasir()
  const today = witaDate(now)
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      // The mata kuliah are read below and Lulus written after: Mulai semester (class rows exclusive) waits, or goes first
      await classRowsShared(tx)
      const rows = await targets(target, tx, true)
      if (rows.length) {
        await tx.select({ id: students.id }).from(students).where(inArray(students.id, rows.map((r) => r.studentId))).orderBy(asc(students.id)).for('share')
        await lockClassWriters(tx, rows.map((r) => r.id))
      }
      const skipped: Skip[] = []
      const changed: string[] = []
      for (const r of rows) {
        const look = await lookAt(tx, r.id)
        const [ta] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, r.id))
        const skip = luluskanSkip(r, look, { ta: ta ?? null, kurikulum: await missingKurikulumSemesters(tx, r.id), gaps: await courseGaps(tx, r.id) })
        if (skip) {
          skipped.push(skip)
          continue
        }
        // The day that decides the gelombang: the tugas akhir's for D3, else the laporan's (latest_magang)
        const [final] = await tx.select({ on: latestMagang.finalReceivedOn }).from(latestMagang).where(eq(latestMagang.studentProfileId, r.id))
        await becomeLulus(tx, r.id, today, final.on!, 'luluskan', actor)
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
export async function lockEntry(tx: DbOrTx, profileId: string) {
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
      await assertCarriedOpen(tx, entry.id, look)
      const m = look.latest
      if (!m?.laporanDriveId) throw stepChanged()
      let removed: Period | undefined
      let current = look.period
      if (current.status === 'lulus') ({ removed, current } = await removeLulus(tx, entry.id, entry.alumniStatus, 'unggah'))
      else if (current.status !== 'in_house' || !(await laporanIsLatest(tx, current, m.id))) throw laterThanLaporan(current)
      // A D3 tugas akhir stands on this laporan, the entry's own or one carried to the D3 entry (latest_magang)
      const [ta] = await tx.select({ id: tugasAkhir.id }).from(tugasAkhir).innerJoin(latestMagang, eq(latestMagang.studentProfileId, tugasAkhir.studentProfileId))
        .where(and(eq(latestMagang.magangId, m.id), isNotNull(tugasAkhir.driveId)))
      if (ta) throw new AppError(409, 'TUGAS_AKHIR_ADA', 'Tugas akhirnya sudah diunggah. Urungkan unggah tugas akhir dulu, lalu urungkan unggah laporan.')
      // After the step checks, so a Lulus is named first (Urungkan lulus). The nilai were given for this laporan and this
      // magang; they are emptied first, by hand, so none is lost without a word
      if (m.ujianLaporanScore !== null || (m.endedByLaporan && m.magangScore !== null)) {
        throw new AppError(409, 'NILAI_ADA', 'Nilainya sudah diisi untuk laporan ini. Kosongkan nilainya dulu, lalu urungkan unggah laporan.')
      }
      // The upload recorded this magang's Kembali: the In house period that Kembali began goes too
      if (m.endedByLaporan && current.status === 'in_house') {
        if (current.magangId !== m.id) throw stepChanged()
        ;({ removed, current } = await removeLatestPeriod(tx, entry.id, actor))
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
 * student is back to waiting for Luluskan (Laporan diterima). A Lulus the upload made is undone with Urungkan unggah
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
