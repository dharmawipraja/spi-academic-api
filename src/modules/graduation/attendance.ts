import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Reason } from '../../lib/fields.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { kasirSyncedAt, syncKasir } from '../kasir/service.ts'
import { latestMagang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { joinableRound } from './join.ts'
import { joinDaySql, lockRounds } from './rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from './schema.ts'
import type { wisudaOutcomeEnum } from './schema.ts'
import { WisudaWord, laporanDayOf, rupiah, wisudaStatus } from './words.ts'
import { firstRow } from '../../lib/rows.ts'

// Tutup gelombang = attendance (spec 2026-11-18 §6.4): the attendance sheet, closing with who came, and Koreksi kehadiran.

// What closing records for those who can't be Hadir; Koreksi kehadiran turns only the second into Hadir
const BELUM_BAYAR_REASON = 'belum bayar biaya wisuda'
const BELUM_LUNAS_REASON = 'biaya kuliah belum lunas'

type Outcome = (typeof wisudaOutcomeEnum.enumValues)[number]
const Count = z.number().int()
// When the figures the decision used last came from kasir (null until the first sync since the API started); kasir down
// means the stored copy decided
const KasirSyncedAt = z.string().nullable()
const syncedAt = () => kasirSyncedAt()?.toISOString() ?? null

const roundNotFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')

// One student of the open gelombang on the attendance page. preTicked: Terdaftar with the fee ticked and the gelombang
// joined before the ceremony (staff untick no-shows). canAttend: Terdaftar, the only ones who can be Hadir. note: why a
// row is not pre-ticked. reason: the Tidak ikut reason closing records for those who can't be Hadir. sisa: what is left
// of biaya kuliah for Biaya kuliah belum lunas (null when kasir has no Total bayar).
const AttendanceRow = z.object({
  id: z.string(),
  nim: z.string(),
  name: z.string(),
  word: WisudaWord,
  preTicked: z.boolean(),
  canAttend: z.boolean(),
  note: z.enum(['bayar_setelah_upacara', 'gabung_setelah_upacara', 'belum_lunas', 'belum_bayar', 'tidak_ikut']).nullable(),
  reason: z.string().nullable(),
  sisa: Count.nullable(),
}).openapi('AttendanceRow')
type AttendanceRow = z.infer<typeof AttendanceRow>

// counts: as pre-ticked. alumni: the gelombang's students who become Alumni at closing; alumniBatal: the Batal wisuda
// students who do (both without a Status alumni yet), for the confirm step
export const AttendanceSheet = z.object({
  rows: z.array(AttendanceRow),
  counts: z.object({ hadir: Count, tidakHadir: Count, tidakIkut: Count }),
  alumni: Count,
  alumniBatal: Count,
  kasirSyncedAt: KasirSyncedAt,
}).openapi('AttendanceSheet')
export type AttendanceSheet = z.infer<typeof AttendanceSheet>

const unique = (ids: string[]) => new Set(ids).size === ids.length
// The wisuda record ids staff marked Hadir
// terdaftar: the students the page showed as Terdaftar (who it let staff tick). When the gelombang's Terdaftar students
// differ, in any order, the page is out of date and closing is refused (KEHADIRAN_BERUBAH, SAK-43). Left out: no check.
export const CloseBody = z.object({
  hadir: z.array(z.uuid()).max(2000).refine(unique, 'Mahasiswa yang sama ditandai hadir dua kali.'),
  terdaftar: z.array(z.uuid()).max(2000).optional(),
}).strict().openapi('RoundCloseBody')

// menunggu: everyone who waits for the next gelombang (Tidak hadir and Tidak ikut). alumni and alumniBatal as on the sheet.
export const CloseResult = z.object({
  diwisuda: Count,
  tidakHadir: Count,
  menunggu: Count,
  alumni: Count,
  alumniBatal: Count,
  kasirSyncedAt: KasirSyncedAt,
}).openapi('RoundCloseResult')
export type CloseResult = z.infer<typeof CloseResult>

// id: the wisuda record's
export const AttendanceFixBody = z.object({ id: z.uuid(), hadir: z.boolean(), reason: Reason }).strict().openapi('AttendanceFixBody')

/** The students of the gelombang with what the sheet and closing read, by NIM */
const inRound = (tx: DbOrTx, roundId: string) => tx
  .select({
    id: wisudaStatus.recordId, profileId: wisudaStatus.studentProfileId, nim: students.nim, name: users.name, word: wisudaStatus.word,
    feePaidAt: wisudaStatus.feePaidAt, joinedAt: wisudaEntries.joinedAt, tidakIkutReason: wisudaStatus.tidakIkutReason,
    outstandingBalance: students.outstandingBalance, alumniStatus: studentProfiles.alumniStatus,
  })
  .from(wisudaStatus)
  .innerJoin(wisudaEntries, and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, wisudaStatus.studentProfileId)))
  .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
  .innerJoin(students, eq(students.id, studentProfiles.studentId))
  .innerJoin(users, eq(users.id, students.userId))
  .where(eq(wisudaStatus.roundId, roundId))
  .orderBy(asc(students.nim))
type InRound = Awaited<ReturnType<typeof inRound>>[number]

// Every Batal wisuda student with no Status alumni yet: closing makes them Alumni too
const batalWithoutAlumni = (tx: DbOrTx) => tx
  .select({ profileId: wisudaStatus.studentProfileId })
  .from(wisudaStatus)
  .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
  .where(and(eq(wisudaStatus.word, 'batal'), isNull(studentProfiles.alumniStatus)))

// A moment before the ceremony; with no ceremony date yet, nothing is after it. Moments, not days: a tick at 10:00 WITA
// after a 09:00 ceremony is after it.
const beforeCeremony = (d: Date | null, ceremonyAt: Date | null) => !ceremonyAt || (!!d && d.getTime() < ceremonyAt.getTime())

function rowOf(r: InRound, ceremonyAt: Date | null): AttendanceRow {
  const base = { id: r.id, nim: r.nim, name: r.name, word: r.word, canAttend: r.word === 'terdaftar', sisa: null }
  switch (r.word) {
    case 'terdaftar': {
      const paidBefore = beforeCeremony(r.feePaidAt, ceremonyAt)
      const preTicked = paidBefore && beforeCeremony(r.joinedAt, ceremonyAt)
      return { ...base, preTicked, note: preTicked ? null : paidBefore ? 'gabung_setelah_upacara' : 'bayar_setelah_upacara', reason: null }
    }
    case 'belum_bayar': return { ...base, preTicked: false, note: 'belum_bayar', reason: BELUM_BAYAR_REASON }
    case 'belum_lunas': return { ...base, preTicked: false, note: 'belum_lunas', reason: BELUM_LUNAS_REASON, sisa: r.outstandingBalance }
    // Tidak ikut; nobody else is in an open gelombang (src/db/invariants.ts)
    default: return { ...base, preTicked: false, note: 'tidak_ikut', reason: r.tidakIkutReason }
  }
}

/**
 * The attendance page of an open gelombang (spec §6.4): every student with whether they start ticked, can be Hadir, and
 * what closing records otherwise, read after kasir (the stored copy when kasir can't be reached).
 */
export async function attendanceSheet(roundId: string): Promise<AttendanceSheet> {
  await syncKasir()
  const [round] = await db.select().from(graduationRounds).where(eq(graduationRounds.id, roundId))
  if (!round) throw roundNotFound()
  if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup. Hasilnya diubah satu per satu lewat Koreksi kehadiran.')
  const students = await inRound(db, roundId)
  const rows = students.map((r) => rowOf(r, round.ceremonyAt))
  const hadir = rows.filter((r) => r.preTicked).length
  const canAttend = rows.filter((r) => r.canAttend).length
  return {
    rows,
    counts: { hadir, tidakHadir: canAttend - hadir, tidakIkut: rows.length - canAttend },
    alumni: students.filter((r) => !r.alumniStatus).length,
    alumniBatal: (await batalWithoutAlumni(db)).length,
    kasirSyncedAt: syncedAt(),
  }
}

// What closing records on a student's entry: Terdaftar ends Hadir or Tidak hadir; everyone else Tidak ikut, with their own
// reason or the automatic one
// tidakIkutAuto marks the two reasons closing wrote itself, so a reason staff typed with the same words is not taken for one
const endingOf = (r: InRound, hadir: Set<string>): { outcome: Outcome; tidakIkutReason: string | null; tidakIkutAuto: boolean } =>
  r.word === 'terdaftar' ? { outcome: hadir.has(r.id) ? 'hadir' : 'tidak_hadir', tidakIkutReason: null, tidakIkutAuto: false }
    : r.word === 'belum_bayar' ? { outcome: 'tidak_ikut', tidakIkutReason: BELUM_BAYAR_REASON, tidakIkutAuto: true }
      : r.word === 'belum_lunas' ? { outcome: 'tidak_ikut', tidakIkutReason: BELUM_LUNAS_REASON, tidakIkutAuto: true }
        : { outcome: 'tidak_ikut', tidakIkutReason: r.tidakIkutReason, tidakIkutAuto: false }

// A Tidak ikut closing wrote itself, for a payment: "biaya kuliah belum lunas", or "belum bayar biaya wisuda" for one who
// paid at the venue (owner, 2026-12-09). Koreksi turns it into Hadir once paid, never into Tidak hadir.
const automaticTidakIkut = (e: { tidakIkutReason: string | null; tidakIkutAuto: boolean }) =>
  e.tidakIkutAuto && (e.tidakIkutReason === BELUM_LUNAS_REASON || e.tidakIkutReason === BELUM_BAYAR_REASON)

// Koreksi kehadiran can change what an entry ended as: Hadir and Tidak hadir, and an automatic Tidak ikut into Hadir
export const correctable = (e: { outcome: Outcome | null; tidakIkutReason: string | null; tidakIkutAuto: boolean }) =>
  e.outcome === 'hadir' || e.outcome === 'tidak_hadir' || (e.outcome === 'tidak_ikut' && automaticTidakIkut(e))

/**
 * Catat kehadiran dan tutup (spec §6.4), after the ceremony. The students staff ticked become Hadir (Sudah diwisuda),
 * which only a Terdaftar student can be; every other Terdaftar student is Tidak hadir; the rest end Tidak ikut, Belum
 * bayar with "belum bayar biaya wisuda" and Biaya kuliah belum lunas with "biaya kuliah belum lunas" (the owner,
 * 2026-11-18): all of them wait for the next gelombang. One audit row per student. Every student of the gelombang, and
 * every Batal wisuda student, with no Status alumni yet becomes Alumni on the closing day. Kasir is read first; when it
 * can't be reached, the stored copy decides.
 */
export async function closeRound(id: string, body: z.infer<typeof CloseBody>, actor: Actor, now = new Date()): Promise<CloseResult> {
  await syncKasir() // outside the transaction, which locks what the sync updates
  return { ...(await db.transaction((tx) => closeRoundIn(tx, id, body, actor, now))), kasirSyncedAt: syncedAt() }
}

/** Catat kehadiran dan tutup inside the caller's transaction, on kasir's figures as stored: the counts it reports */
export async function closeRoundIn(tx: DbOrTx, id: string, body: z.infer<typeof CloseBody>, actor: Actor, now = new Date()): Promise<Omit<CloseResult, 'kasirSyncedAt'>> {
  await lockRounds(tx)
  const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
  if (!round) throw roundNotFound()
  if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup. Hasilnya diubah satu per satu lewat Koreksi kehadiran.')
  // Before the ceremony nobody can have come
  if (!round.ceremonyAt || round.ceremonyAt.getTime() > now.getTime()) {
    throw new AppError(409, 'CEREMONY_NOT_PASSED', round.ceremonyAt
      ? `Upacara wisuda ${round.name} pada ${formatTanggal(witaDate(round.ceremonyAt))}. Catat kehadiran dan tutup setelah upacaranya berlangsung.`
      : 'Isi dulu tanggal upacara wisuda. Gelombang baru bisa ditutup setelah upacaranya berlangsung.')
  }
  const rows = await inRound(tx, id)
  const terdaftar = new Set(rows.filter((r) => r.word === 'terdaftar').map((r) => r.id))
  const wrong = body.hadir.filter((h) => !terdaftar.has(h))
  if (wrong.length) {
    // With the NIM, since names repeat
    const named = rows.filter((r) => wrong.includes(r.id)).map((r) => `${r.name} (${r.nim})`)
    throw new AppError(400, 'HADIR_NOT_ALLOWED', named.length
      ? `Hanya mahasiswa Terdaftar yang bisa ditandai hadir, bukan ${named.join(', ')}. Tanda hadir mereka sudah dihapus dari daftar; periksa daftarnya, lalu simpan lagi.`
      : 'Ada mahasiswa yang sudah tidak ada di gelombang ini. Tanda hadir mereka sudah dihapus dari daftar; periksa daftarnya, lalu simpan lagi.', { ids: wrong })
  }
  if (body.terdaftar) {
    const shown = new Set(body.terdaftar)
    const changed = rows.filter((r) => terdaftar.has(r.id) !== shown.has(r.id))
    if (changed.length || [...shown].some((s) => !rows.some((r) => r.id === s))) {
      const named = changed.map((r) => `${r.name} (${r.nim}) ${terdaftar.has(r.id) ? 'sekarang Terdaftar' : 'tidak lagi Terdaftar'}`)
      throw new AppError(409, 'KEHADIRAN_BERUBAH', `Data kehadiran berubah sejak halaman ini dimuat${named.length ? `: ${named.join(', ')}` : ''}. Periksa daftar terbarunya, lalu simpan lagi. Belum ada yang dicatat.`)
    }
  }
  const hadir = new Set(body.hadir)
  const ended = rows.map((r) => ({ r, end: endingOf(r, hadir) }))
  for (const { r, end } of ended) {
    await tx.update(wisudaEntries).set(end).where(and(eq(wisudaEntries.roundId, id), eq(wisudaEntries.studentProfileId, r.profileId)))
    await recordAudit({ actorId: actor.id, action: 'graduation.attendance_recorded', entityType: 'wisuda_record', entityId: r.id, after: { roundId: id, ...end }, ip: actor.ip }, tx)
  }
  await tx.update(graduationRounds).set({ closedAt: now, updatedAt: now }).where(eq(graduationRounds.id, id))

  const fromRound = rows.filter((r) => !r.alumniStatus).map((r) => r.profileId)
  const batal = (await batalWithoutAlumni(tx)).map((r) => r.profileId)
  const becomeIds = [...fromRound, ...batal]
  // Profiles are locked in id order, like every bulk change, so this can't cross one of them
  if (becomeIds.length) await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(inArray(studentProfiles.id, becomeIds)).orderBy(asc(studentProfiles.id)).for('no key update')
  // The WHERE re-checks the Status alumni, so one staff set a moment ago is never overwritten
  const alumniSince = witaDate(now)
  const placed = becomeIds.length
    ? await tx.update(studentProfiles).set({ alumniStatus: 'alumni', alumniSince, updatedAt: now }).where(and(inArray(studentProfiles.id, becomeIds), isNull(studentProfiles.alumniStatus))).returning({ id: studentProfiles.id })
    : []
  for (const p of placed) {
    await recordAudit({ actorId: actor.id, action: 'student.alumni_updated', entityType: 'student', entityId: p.id, before: { alumniStatus: null }, after: { alumniStatus: 'alumni', alumniSince, roundId: id }, ip: actor.ip }, tx)
  }
  const diwisuda = ended.filter((e) => e.end.outcome === 'hadir').length
  const placedIds = new Set(placed.map((p) => p.id))
  const counts = {
    diwisuda,
    tidakHadir: ended.filter((e) => e.end.outcome === 'tidak_hadir').length,
    menunggu: rows.length - diwisuda,
    alumni: fromRound.filter((p) => placedIds.has(p)).length,
    alumniBatal: batal.filter((p) => placedIds.has(p)).length,
  }
  await recordAudit({ actorId: actor.id, action: 'graduation.round_closed', entityType: 'graduation_round', entityId: id, after: { name: round.name, ...counts }, ip: actor.ip }, tx)
  return counts
}

const OUTCOME_WORDS: Record<Outcome, string> = { hadir: 'Hadir', tidak_hadir: 'Tidak hadir', tidak_ikut: 'Tidak ikut' }

/**
 * Koreksi kehadiran (spec §6.4), one student of a closed gelombang at a time, with a reason, until a later gelombang has
 * closed. It flips Hadir and Tidak hadir, and turns the Tidak ikut closing wrote itself ("biaya kuliah belum lunas", "belum
 * bayar biaya wisuda") into Hadir once the fee is ticked and kasir shows lunas (read fresh; owner, 2026-12-09). Hadir needs the fee tick and no Batal wisuda, and takes the student out of the open gelombang. A student
 * made Tidak hadir waits, and joins the open gelombang their laporan day allows, as Ikutkan wisuda lagi does. Status
 * alumni doesn't change: closing gave it to both.
 */
export async function fixAttendance(roundId: string, body: z.infer<typeof AttendanceFixBody>, actor: Actor): Promise<void> {
  await syncKasir() // outside the transaction, as closing reads it
  await db.transaction((tx) => fixAttendanceIn(tx, roundId, body, actor))
}

/** Koreksi kehadiran inside the caller's transaction, on kasir's figures as stored */
export async function fixAttendanceIn(tx: DbOrTx, roundId: string, body: z.infer<typeof AttendanceFixBody>, actor: Actor): Promise<void> {
  await lockRounds(tx)
  const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, roundId))
  if (!round) throw roundNotFound()
  if (!round.closedAt) throw new AppError(409, 'ROUND_NOT_CLOSED', `${round.name} belum ditutup. Kehadirannya dicatat lewat Catat kehadiran dan tutup.`)
  const [later] = await tx.select({ name: graduationRounds.name }).from(graduationRounds).where(gt(graduationRounds.closedAt, round.closedAt)).orderBy(asc(graduationRounds.closedAt)).limit(1)
  if (later) {
    // The record stays as it is. Where the student sat in a later gelombang that is still the latest closed one and
    // Koreksi kehadiran would take that entry, the refusal points to it; nowhere else.
    const [owner] = await tx.select({ profileId: wisudaRecords.studentProfileId }).from(wisudaRecords).where(eq(wisudaRecords.id, body.id))
    const [theirs] = owner
      ? await tx.select({ name: graduationRounds.name, closedAt: graduationRounds.closedAt, outcome: wisudaEntries.outcome, tidakIkutReason: wisudaEntries.tidakIkutReason, tidakIkutAuto: wisudaEntries.tidakIkutAuto }).from(wisudaEntries).innerJoin(graduationRounds, eq(graduationRounds.id, wisudaEntries.roundId))
        .where(and(eq(wisudaEntries.studentProfileId, owner.profileId), gt(graduationRounds.closedAt, round.closedAt))).orderBy(desc(graduationRounds.closedAt)).limit(1)
      : []
    const [after] = theirs ? await tx.select({ id: graduationRounds.id }).from(graduationRounds).where(gt(graduationRounds.closedAt, theirs.closedAt!)).limit(1) : []
    const there = theirs && !after && correctable(theirs) ? ` Bila kehadirannya di ${theirs.name} salah, koreksi di sana.` : ''
    throw new AppError(409, 'LATER_ROUND_CLOSED', `Kehadiran di ${round.name} tetap seperti tercatat: ${later.name} sudah ditutup.${there}`)
  }
  // Locked as every wisuda action locks it, then read
  const [record] = await tx.select({ id: wisudaRecords.id, profileId: wisudaRecords.studentProfileId }).from(wisudaRecords).where(eq(wisudaRecords.id, body.id)).for('update')
  const [entry] = record ? await tx.select().from(wisudaEntries).where(and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, record.profileId))) : []
  if (!record || !entry) throw new AppError(404, 'STUDENT_NOT_IN_ROUND', `Mahasiswa ini tidak tercatat di ${round.name}. Muat ulang halaman, lalu coba lagi.`)
  const state = firstRow(await tx
    .select({ word: wisudaStatus.word, feePaidAt: wisudaStatus.feePaidAt, lunas: wisudaStatus.lunas, openRoundId: wisudaStatus.roundId, totalFee: students.totalFee, outstandingBalance: students.outstandingBalance, finalReceivedOn: joinDaySql })
    .from(wisudaStatus)
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, wisudaStatus.studentProfileId))
    .where(eq(wisudaStatus.recordId, record.id)))
  const from = entry.outcome!
  const to: Outcome = body.hadir ? 'hadir' : 'tidak_hadir'
  if (from === to) throw new AppError(400, 'FIX_NOT_ALLOWED', `Kehadirannya sudah tercatat ${OUTCOME_WORDS[to]} di ${round.name}. Tidak ada yang diubah.`)
  const automatic = automaticTidakIkut(entry)
  if (from === 'tidak_ikut' && automatic && to !== 'hadir') {
    const after = entry.tidakIkutReason === BELUM_LUNAS_REASON ? 'setelah biaya kuliahnya lunas' : 'setelah biaya wisudanya ditandai dibayar'
    throw new AppError(400, 'FIX_NOT_ALLOWED', `Tercatat Tidak ikut (${entry.tidakIkutReason}) di ${round.name}. Koreksinya hanya menjadi Hadir, ${after}.`)
  }
  if (from === 'tidak_ikut' && !automatic) {
    throw new AppError(400, 'FIX_NOT_ALLOWED', `Tercatat Tidak ikut (${entry.tidakIkutReason}) di ${round.name}, jadi kehadirannya tidak bisa dikoreksi. Hanya Tidak ikut karena biaya kuliah belum lunas atau belum bayar biaya wisuda yang bisa menjadi Hadir.`)
  }
  const at = new Date()
  const audit: { before: Record<string, unknown>; after: Record<string, unknown> } = {
    before: { roundId, outcome: from, tidakIkutReason: entry.tidakIkutReason },
    after: { roundId, outcome: to, tidakIkutReason: null, reason: body.reason },
  }
  if (to === 'hadir') {
    if (state.word === 'batal') throw new AppError(400, 'BATAL_WISUDA', 'Sedang Batal wisuda. Pilih Ikutkan wisuda lagi dulu, lalu koreksi kehadirannya.')
    // Hadir needs the tick (closing only makes a ticked student Hadir); a waiting student's tick can be removed
    if (!state.feePaidAt) throw new AppError(400, 'BELUM_BAYAR', 'Biaya wisudanya tidak lagi ditandai dibayar. Tandai sudah bayar dulu (di gelombang yang dibuka), lalu koreksi kehadirannya.')
    if (from === 'tidak_ikut' && !state.lunas) {
      // With no Total bayar at kasir, the tick Lunas, dikonfirmasi keuangan is the way (SAK-111)
      const message = state.totalFee === null || state.outstandingBalance === null
        ? 'Biaya kuliah belum lunas (Total bayar belum diisi di kasir). Centang Lunas, dikonfirmasi keuangan di halaman mahasiswanya setelah keuangan mengonfirmasi, lalu koreksi kehadirannya.'
        : `Biaya kuliah belum lunas (sisa ${rupiah(state.outstandingBalance)}). Koreksi menjadi Hadir setelah kasir mencatat lunas.`
      // With the time kasir's figures last came in, as every answer decided on them (Review Focus 3)
      throw new AppError(400, 'BIAYA_KULIAH_BELUM_LUNAS', message, { kasirSyncedAt: syncedAt() })
    }
    // Sudah diwisuda: out of the open gelombang it joined meanwhile
    if (state.openRoundId) {
      await tx.delete(wisudaEntries).where(and(eq(wisudaEntries.roundId, state.openRoundId), eq(wisudaEntries.studentProfileId, record.profileId)))
      audit.after.leftRoundId = state.openRoundId
    }
  } else {
    // Waiting again: in the open gelombang if its Pendaftaran tutup takes the laporan day, as Ikutkan wisuda lagi does
    const who = firstRow(await tx.select({ nim: students.nim, name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId))
      .innerJoin(studentProfiles, eq(studentProfiles.studentId, students.id)).where(eq(studentProfiles.id, record.profileId)))
    const joined = await joinableRound(tx, laporanDayOf(state.finalReceivedOn, who))
    if (joined) {
      await tx.insert(wisudaEntries).values({ roundId: joined.id, studentProfileId: record.profileId, joinedAt: at })
      Object.assign(audit.after, { joinedRoundId: joined.id, joinedAt: at.toISOString() })
    }
  }
  await tx.update(wisudaEntries).set({ outcome: to, tidakIkutReason: null, tidakIkutAuto: false }).where(and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, record.profileId)))
  await recordAudit({ actorId: actor.id, action: 'graduation.attendance_fixed', entityType: 'wisuda_record', entityId: record.id, ...audit, ip: actor.ip }, tx)
}
