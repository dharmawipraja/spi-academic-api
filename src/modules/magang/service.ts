import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Skip, skipOf } from '../../lib/skip.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { partners } from '../partners/schema.ts'
import { assertPartner } from '../partners/service.ts'
import { targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { addStep, currentPeriod, moveMagangDay, periodOwner, removeLatestPeriod } from '../students/periods.ts'
import { lockOpenKelas } from '../students/classes.ts'
import { CURRENT_STATUSES, STUDENT_STATUS_LABELS, statusPeriods, studentProfiles } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, isAway, isFinal, mapPgError } from '../students/service.ts'
import { clearPembimbingGrade, deleteEmptyGraders, hasGradeParts, pembimbingClash } from './grades.ts'
import { magang, magangPlaces, tugasAkhir } from './schema.ts'
import type { MagangUndoStep } from './state.ts'
import { firstRow } from '../../lib/rows.ts'

// changedIds: the program entries changed, so Urungkan reaches them after a "select all matching" action too. Each
// skip names its student and says what to do (lib/skip.ts).
export const MagangBulkResult = z.object({ changed: z.number().int(), changedIds: z.array(z.string()), skipped: z.array(Skip) }).openapi('MagangBulkResult')
export type MagangBulkResult = z.infer<typeof MagangBulkResult>

type Row = { id: string; nim: string; name: string; status: StudentStatus; statusSince: string | null }
const result = (changed: { id: string }[], skipped: Skip[]): MagangBulkResult => ({ changed: changed.length, changedIds: changed.map((r) => r.id), skipped })
const label = (s: StudentStatus) => STUDENT_STATUS_LABELS[s]
const day = formatTanggal
const notInMagang = (r: Row) => skipOf(r, 'TIDAK_SEDANG_MAGANG', `Tidak sedang magang (statusnya ${label(r.status)}). Pilih mahasiswa dari daftar Sedang magang.`)
const notInHouse = (r: Row) => skipOf(r, 'BUKAN_IN_HOUSE', r.status === 'training'
  ? 'Sudah sedang magang. Untuk tempat lain, pakai Pindah tempat.'
  : isAway(r.status) ? `Statusnya ${label(r.status)}. Ubah statusnya ke In house dulu, lalu mulai magang.`
    : r.status === 'lulus' ? 'Sudah Lulus, jadi tidak magang lagi di program ini. Untuk program berikutnya, pakai Lanjut program.'
      : 'Sudah Naik program. Mulai magang di data programnya yang baru.')
// Back from magang, Menunggu laporan or Laporan diterima: no new magang (owner, 2026-11-19), a failing nilai ujian laporan
// magang included (staff change the nilai instead). The screens offer Mulai for Belum magang.
const backFromMagang = (r: Row, laporanIn: boolean) => skipOf(r, 'SUDAH_KEMBALI', laporanIn
  ? 'Laporan akhirnya sudah diterima: isi nilainya, lalu luluskan.'
  : 'Sudah kembali dari tempat magang dan menunggu laporan akhir: unggah laporannya. Bila ia pindah ke tempat lain, bukan kembali, pakai Urungkan kembali lalu Pindah tempat.')

/**
 * The step asked for is no longer the latest. With a magang that has no step left to undo (`nothingToUndo`), a status step
 * came after it: Naik program, Lulus, or a Cuti or Keluar since. That one is named, so staff know what to do instead.
 */
function staleStep(r: Row, nothingToUndo: boolean): Skip {
  const stale = (message: string) => skipOf(r, 'LANGKAH_BERUBAH', message)
  if (nothingToUndo && r.status === 'naik_program') return stale('Sudah Naik program, jadi langkah magangnya tidak diurungkan lagi. Urungkan lanjut program dulu bila langkah itu salah.')
  if (nothingToUndo && r.status === 'lulus') return stale('Sudah Lulus, jadi langkah magangnya tidak diurungkan lagi. Urungkan lulus dulu bila Lulus-nya salah.')
  if (nothingToUndo && isAway(r.status)) {
    return stale(`Statusnya ${label(r.status)}${r.statusSince ? ` sejak ${day(r.statusSince)}` : ''}, setelah langkah itu. Bila tanggal magangnya salah, ubah lewat Perbaiki di bagian Magang mahasiswa.`)
  }
  return stale('Langkah magang terakhirnya sudah berubah. Muat ulang halaman, lalu coba lagi.')
}

/**
 * The one way a magang is made: the magang and its first place, which carries Mulai. Status and audit stay with the
 * caller. Only the import may leave Mulai unknown, and it says so with `fromImport`. Returns the magang's id.
 */
export async function insertMagang(tx: DbOrTx, m: {
  profileId: string; supervisorId: string; partnerId: string; startedOn: string | null
  endedOn?: string; endedAs?: 'kembali' | 'berhenti'; fromImport?: boolean
}): Promise<string> {
  const row = firstRow(await tx.insert(magang).values({
    studentProfileId: m.profileId, supervisorId: m.supervisorId, endedOn: m.endedOn, endedAs: m.endedAs, fromImport: m.fromImport ?? false,
  }).returning({ id: magang.id }))
  await tx.insert(magangPlaces).values({ magangId: row.id, partnerId: m.partnerId, startedOn: m.startedOn })
  return row.id
}

type Place = { id: string; magangId: string; partnerId: string; name: string; startedOn: string | null }
/**
 * Urungkan back to Training needs an active dosen pembimbing: null while the magang's still is one, otherwise what to tell
 * staff, naming them. assertLecturer share-locks the dosen, so switching them off waits for this or goes first.
 */
async function inactivePembimbing(tx: DbOrTx, supervisorId: string): Promise<string | null> {
  try {
    await assertLecturer(tx, supervisorId)
    return null
  } catch (err) {
    if (!(err instanceof AppError && err.code === 'NOT_A_LECTURER')) throw err
    const dosen = firstRow(await tx.select({ name: users.name }).from(users).where(eq(users.id, supervisorId)))
    return `Dosen pembimbingnya, ${dosen.name}, sudah tidak aktif. Pilih dosen pembimbing pengganti, lalu urungkan lagi.`
  }
}

/**
 * Who supervises a magang about to run again (Urungkan kembali, Urungkan unggah laporan): its own dosen pembimbing while
 * active, else the `replacement` staff picked. Nothing is written: a refusal comes back for the caller to throw or skip by.
 */
export async function reopenUnder(tx: DbOrTx, m: { id: string; supervisorId: string }, replacement?: string): Promise<{ code: 'PEMBIMBING_TIDAK_AKTIF' | 'DOSEN_SAMA'; refused: string } | { code: null; replacement?: string }> {
  const inactive = await inactivePembimbing(tx, m.supervisorId)
  if (!inactive) return { code: null }
  if (!replacement) return { code: 'PEMBIMBING_TIDAK_AKTIF', refused: inactive }
  const clash = await pembimbingClash(tx, m.id, replacement)
  return clash ? { code: 'DOSEN_SAMA', refused: clash } : { code: null, replacement }
}

/** The magang runs again, under the replacement reopenUnder gave, if any: the old pembimbing's nilai row goes with them */
export async function reopenMagang(tx: DbOrTx, magangId: string, replacement?: string): Promise<void> {
  await tx.update(magang).set({ endedOn: null, endedAs: null, ...(replacement && { supervisorId: replacement }), updatedAt: new Date() }).where(eq(magang.id, magangId))
  if (replacement) await clearPembimbingGrade(tx, magangId)
}

/** The places of these magang, oldest first (an imported magang's undated first place leads) */
const placesOf = async (tx: DbOrTx, magangIds: string[]): Promise<Place[]> => magangIds.length
  ? tx.select({ id: magangPlaces.id, magangId: magangPlaces.magangId, partnerId: magangPlaces.partnerId, name: partners.name, startedOn: magangPlaces.startedOn })
    .from(magangPlaces).innerJoin(partners, eq(partners.id, magangPlaces.partnerId))
    .where(inArray(magangPlaces.magangId, magangIds)).orderBy(sql`${magangPlaces.startedOn} asc nulls first`)
  : []

/** The running magang of each profile with its current place, the latest one */
export async function runningOf(tx: DbOrTx, profileIds: string[]) {
  const out = new Map<string, { id: string; supervisorId: string; place: Place }>()
  if (!profileIds.length) return out
  const rows = await tx.select({ profileId: magang.studentProfileId, id: magang.id, supervisorId: magang.supervisorId })
    .from(magang).where(and(inArray(magang.studentProfileId, profileIds), isNull(magang.endedAs)))
  const places = await placesOf(tx, rows.map((r) => r.id))
  for (const r of rows) {
    const place = places.filter((p) => p.magangId === r.id).at(-1)
    if (place) out.set(r.profileId, { id: r.id, supervisorId: r.supervisorId, place })
  }
  return out
}

/**
 * Mulai magang: each In house student not back from a magang (Belum magang) gets a running magang at that Tempat magang
 * under that dosen pembimbing, and becomes Training from `since` (today when left out), a new period. The day may be the
 * day the latest magang ended or the current status began, not earlier. Anyone else, or that day, is skipped and named.
 */
export async function startMagang(target: BulkTarget, input: { ojtPartnerId: string; supervisorId: string; since?: string }, actor: Actor): Promise<MagangBulkResult> {
  const startedOn = input.since ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      await assertPartner(tx, input.ojtPartnerId)
      // Share-locks the dosen: switching them off waits for this and then counts these students, or goes first
      await assertLecturer(tx, input.supervisorId)
      const rows = await targets(target, tx, true)
      // A D3 tugas akhir stands on the magang, undone by hand first (a safety net: a magang back as Kembali is skipped above)
      const withTugasAkhir = new Set(rows.length
        ? (await tx.select({ id: tugasAkhir.studentProfileId }).from(tugasAkhir).where(and(inArray(tugasAkhir.studentProfileId, rows.map((r) => r.id)), isNotNull(tugasAkhir.driveId)))).map((t) => t.id)
        : [])
      const skipped: Skip[] = []
      const starting: typeof rows = []
      for (const r of rows) {
        if (r.status !== 'in_house') { skipped.push(notInHouse(r)); continue }
        if (r.magangEndedAs === 'kembali') { skipped.push(backFromMagang(r, r.laporanIn)); continue }
        if (withTugasAkhir.has(r.id)) { skipped.push(skipOf(r, 'TUGAS_AKHIR_ADA', 'Tugas akhirnya sudah diunggah. Urungkan unggah tugas akhir dulu, lalu mulai magang lagi.')); continue }
        // The later of the two: the period the latest magang's end began starts on that end, and later ones after it
        const bound = [r.magangEndedOn, r.statusSince].filter((d): d is string => !!d).sort().at(-1)
        if (bound && startedOn < bound) {
          skipped.push(bound === r.magangEndedOn
            ? skipOf(r, 'BEFORE_PREVIOUS_MAGANG', `Magang sebelumnya berakhir ${day(bound)}. Pilih tanggal Mulai pada atau setelahnya.`)
            : skipOf(r, 'PERIOD_DATE', `Statusnya ${label(r.status)} sejak ${day(bound)}. Pilih tanggal Mulai pada atau setelahnya.`))
          continue
        }
        starting.push(r)
      }
      for (const r of starting) {
        await addStep(tx, r.id, { status: 'training', startedOn, magang: { supervisorId: input.supervisorId, partnerId: input.ojtPartnerId }, actor })
        await recordAudit({
          actorId: actor.id, action: 'magang.started', entityType: 'student', entityId: r.id,
          before: { status: r.status, statusSince: r.statusSince },
          after: { status: 'training', statusSince: startedOn, ojtPartnerId: input.ojtPartnerId, supervisorId: input.supervisorId }, ip: actor.ip,
        }, tx)
      }
      return result(starting, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * Kembali dari tempat magang: each Training student's running magang ends as Kembali on `on` (today when left out) and
 * the student is In house from that day, a new period that magang's end began. Kelas and classes stay as they are.
 * Anyone else, or a day before the current place began, is skipped and named.
 */
export async function returnMagang(target: BulkTarget, input: { on?: string }, actor: Actor): Promise<MagangBulkResult> {
  const on = input.on ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      const rows = await targets(target, tx, true)
      const running = await runningOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const skipped: Skip[] = []
      const returning: typeof rows = []
      for (const r of rows) {
        const m = running.get(r.id)
        if (!m) skipped.push(notInMagang(r))
        else if (m.place.startedOn && on < m.place.startedOn) skipped.push(skipOf(r, 'TANGGAL_KEMBALI', `Mulai di ${m.place.name} ${day(m.place.startedOn)}. Pilih tanggal kembali pada atau setelahnya.`))
        else returning.push(r)
      }
      await lockOpenKelas(tx, returning.map((r) => r.id))
      for (const r of returning) {
        // In house from that day ends the running magang as Kembali
        await addStep(tx, r.id, { status: 'in_house', startedOn: on, actor })
        await recordAudit({
          actorId: actor.id, action: 'magang.returned', entityType: 'student', entityId: r.id,
          before: { status: r.status, statusSince: r.statusSince }, after: { status: 'in_house', statusSince: on, magang: 'kembali' }, ip: actor.ip,
        }, tx)
      }
      return result(returning, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * Pindah tempat: a new place from `on` (today when left out); the student stays Training under the same dosen
 * pembimbing, so Urungkan pindah undoes exactly one step (a new dosen is Ganti dosen pembimbing).
 * Staf Akademik only: a dosen's own Pindah tempat was taken away (owner, 2026-12-04).
 */
export async function moveMagang(target: BulkTarget, input: { ojtPartnerId: string; on?: string }, actor: Actor): Promise<MagangBulkResult> {
  const on = input.on ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      await assertPartner(tx, input.ojtPartnerId)
      const rows = await targets(target, tx, true)
      const running = await runningOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const skipped: Skip[] = []
      const moving: typeof rows = []
      for (const r of rows) {
        const m = running.get(r.id)
        if (!m) skipped.push(notInMagang(r))
        else if (m.place.partnerId === input.ojtPartnerId) skipped.push(skipOf(r, 'TEMPAT_SAMA', `Sudah di ${m.place.name}. Pilih tempat magang lain.`))
        else if (m.place.startedOn && on <= m.place.startedOn) skipped.push(skipOf(r, 'TANGGAL_PINDAH', `Mulai di ${m.place.name} ${day(m.place.startedOn)}. Pilih tanggal pindah setelahnya.`))
        else moving.push(r)
      }
      for (const r of moving) {
        const m = running.get(r.id)!
        await tx.insert(magangPlaces).values({ magangId: m.id, partnerId: input.ojtPartnerId, startedOn: on })
        await recordAudit({
          actorId: actor.id, action: 'magang.moved', entityType: 'student', entityId: r.id,
          before: { ojtPartnerId: m.place.partnerId }, after: { ojtPartnerId: input.ojtPartnerId, startedOn: on }, ip: actor.ip,
        }, tx)
      }
      return result(moving, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * Ganti dosen pembimbing: the only way to change a running magang's dosen. The running magang of each Training student
 * gets the new dosen, in place; the audit row keeps the old one. One already under that dosen is left as is: not
 * counted and not skipped, since there is nothing to do.
 */
export async function changeSupervisor(target: BulkTarget, input: { supervisorId: string }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      await assertLecturer(tx, input.supervisorId)
      const rows = await targets(target, tx, true)
      const running = await runningOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const skipped: Skip[] = rows.filter((r) => !running.has(r.id)).map(notInMagang)
      const changing: typeof rows = []
      for (const r of rows.filter((x) => running.has(x.id) && running.get(x.id)!.supervisorId !== input.supervisorId)) {
        // A penguji picked before an Urungkan kembali stays on the magang; the three dosen penilai are different people
        const clash = await pembimbingClash(tx, running.get(r.id)!.id, input.supervisorId, 'berjalan')
        if (clash) skipped.push(skipOf(r, 'DOSEN_SAMA', clash))
        else changing.push(r)
      }
      for (const r of changing) {
        await tx.update(magang).set({ supervisorId: input.supervisorId, updatedAt: new Date() }).where(eq(magang.id, running.get(r.id)!.id))
        await clearPembimbingGrade(tx, running.get(r.id)!.id)
        await recordAudit({
          actorId: actor.id, action: 'magang.supervisor_changed', entityType: 'student', entityId: r.id,
          before: { supervisorId: running.get(r.id)!.supervisorId }, after: { supervisorId: input.supervisorId }, ip: actor.ip,
        }, tx)
      }
      return result(changing, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const latestOf = async (tx: DbOrTx, profileId: string) =>
  (await tx.select().from(magang).where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1))[0]

/** The profile's latest magang with the step Urungkan would undo on it; null when there is none */
async function lastStep(tx: DbOrTx, profileId: string) {
  const [p] = await tx.select({ seq: statusPeriods.seq, status: statusPeriods.status, startedOn: statusPeriods.startedOn, reason: statusPeriods.reason, magangId: statusPeriods.magangId })
    .from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, profileId), eq(statusPeriods.current, true)))
  // Lulus and Naik program close the entry; a later program only grows from one of those (Lanjut program)
  if (!p || isFinal(p.status)) return null
  const m = await latestOf(tx, profileId)
  if (!m) return null
  let step: MagangUndoStep | null
  if (!m.endedAs) {
    const { n } = firstRow(await tx.select({ n: sql<number>`count(*)::int` }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id)))
    // Mulai began the current period; an imported magang's Training is its entry's first period, with none to go back to
    step = n > 1 ? 'pindah' : p.magangId === m.id && p.seq > 1 ? 'mulai' : null
  // An ended magang's end is the last step only while the current period is the one that end began, and not an entry's
  // first period (an imported row back from magang), which has no Training period to go back to
  } else if (p.magangId !== m.id || p.seq === 1) step = null
  // With its laporan in, the laporan is the later step (Urungkan unggah laporan)
  else if (m.endedAs === 'kembali') step = p.status === 'in_house' && !m.laporanDriveId ? 'kembali' : null
  else step = isAway(p.status) ? 'berhenti' : null
  return step ? { step, p, m } : null
}

/** The last magang step Urungkan can undo for this program entry, or null; the student page offers it */
export async function undoStepOf(tx: DbOrTx, profileId: string): Promise<MagangUndoStep | null> {
  return (await lastStep(tx, profileId))?.step ?? null
}

/**
 * Urungkan the last magang step, for each student whose last step is still `step`, so a bulk Mulai or Kembali is
 * undone on the same students. Anyone whose last step is another (or none) is skipped and named, and so is an imported
 * magang's Mulai (corrected with Perbaiki, never deleted). A Kembali or Berhenti whose magang would reopen under a dosen
 * no longer active reopens under `supervisorId` when given, and is skipped and named otherwise.
 */
export async function undoMagangStep(input: { ids: string[]; step: MagangUndoStep; supervisorId?: string }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      // Share-locked like any dosen a magang is put under
      if (input.supervisorId) await assertLecturer(tx, input.supervisorId)
      // Locked before the step is read: an upload or another undo of the same student goes first or waits
      const rows = await targets({ ids: input.ids }, tx, true)
      // Undoing Mulai magang brings a student back In house, which locks their kelas (students/classes.ts lockOpenKelas)
      if (input.step === 'mulai') await lockOpenKelas(tx, rows.map((r) => r.id))
      const skipped: Skip[] = []
      const changed: typeof rows = []
      for (const r of rows) {
        const last = await lastStep(tx, r.id)
        if (last?.step !== input.step) {
          // The step asked for is checked first: an imported magang moved since has the move as its latest step. With no
          // step to undo, a running imported magang's own start is the latest: Perbaiki corrects it, Urungkan never deletes it.
          const latest = last ? undefined : await latestOf(tx, r.id)
          skipped.push(input.step === 'mulai' && latest?.fromImport && !latest.endedAs
            ? skipOf(r, 'MAGANG_DARI_IMPOR', 'Magang ini dari impor; perbaiki lewat Perbaiki.')
            : staleStep(r, !!latest))
          continue
        }
        const { p, m } = last
        // A nilai ujian laporan magang given on this magang is emptied first, by hand, so it isn't lost without a word; dosen
        // picked alone stay with a reopened magang and go with a deleted one
        const ujian = { exam: 'ujian_laporan' as const, magangId: m.id }
        if ((last.step === 'kembali' || last.step === 'mulai') && await hasGradeParts(tx, ujian)) {
          skipped.push(skipOf(r, 'NILAI_ADA', `Nilai ujian laporan magangnya sudah diisi. Kosongkan nilainya dulu, lalu urungkan ${last.step === 'mulai' ? 'mulai magang' : 'kembali'}.`))
          continue
        }
        let replacement: string | undefined
        if (last.step === 'kembali' || last.step === 'berhenti') {
          const under = await reopenUnder(tx, m, input.supervisorId)
          if (under.code) {
            skipped.push(skipOf(r, under.code, under.refused))
            continue
          }
          replacement = under.replacement
        }
        // Out of Keluar, back to Training: a student studies one program at a time, and may have started another since
        if (last.step === 'berhenti' && p.status === 'keluar') {
          const [other] = await tx.select({ id: statusPeriods.studentProfileId }).from(statusPeriods)
            .where(and(eq(statusPeriods.studentId, r.studentId), eq(statusPeriods.current, true), inArray(statusPeriods.status, [...CURRENT_STATUSES]), ne(statusPeriods.studentProfileId, r.id)))
          if (other) {
            skipped.push(skipOf(r, 'ANOTHER_PROFILE_ACTIVE', 'Sudah punya data program lain yang In house, Magang atau Cuti, jadi tidak kembali berstatus Magang. Ubah status data itu dulu, lalu urungkan lagi.'))
            continue
          }
        }
        const place = (await placesOf(tx, [m.id])).at(-1)!
        // Every step but Pindah began the current period: it goes, and the one before is current again with its own day.
        // Before the magang is deleted, which the period names.
        const back = last.step === 'pindah' ? undefined : (await removeLatestPeriod(tx, r.id, actor)).current
        if (last.step === 'mulai') {
          await deleteEmptyGraders(tx, ujian)
          await tx.delete(magang).where(eq(magang.id, m.id))
        } else if (last.step === 'pindah') await tx.delete(magangPlaces).where(eq(magangPlaces.id, place.id))
        else await reopenMagang(tx, m.id, replacement)
        // A Keluar student's sessions ended with the Keluar; they sign in again, so nothing comes back
        await recordAudit({
          actorId: actor.id, action: 'magang.undone', entityType: 'student', entityId: r.id,
          before: { status: p.status, statusSince: p.startedOn, statusReason: p.reason, ojtPartnerId: place.partnerId, supervisorId: m.supervisorId },
          // The place an Urungkan pindah deletes is kept here, its day included: nothing else remembers it
          after: {
            step: last.step, ...(back && { status: back.status, statusSince: back.startedOn }),
            ...(last.step === 'pindah' && { deletedPlace: { partnerId: place.partnerId, startedOn: place.startedOn } }), ...(replacement && { supervisorId: replacement }),
          }, ip: actor.ip,
        }, tx)
        changed.push(r)
      }
      return result(changed, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const placeNotFound = () => new AppError(404, 'MAGANG_PLACE_NOT_FOUND', 'Tempat magang ini tidak ada lagi. Muat ulang halamannya.')
const magangNotFound = () => new AppError(404, 'MAGANG_NOT_FOUND', 'Magang ini tidak ada lagi. Muat ulang halamannya.')
const magangLocked = (status: StudentStatus) =>
  new AppError(409, 'MAGANG_LOCKED', `Mahasiswa ini sudah ${label(status)}, jadi magangnya tidak diubah lagi. ${status === 'lulus' ? 'Urungkan lulus' : 'Urungkan lanjut program'} dulu bila magangnya perlu diperbaiki.`)
const noEndDate = () => new AppError(400, 'NO_END_DATE', 'Magang ini masih berjalan, jadi belum ada tanggal berakhir. Bila mahasiswanya sudah kembali, catat Kembali dari tempat magang dulu.')
const useGantiDosen = () => new AppError(400, 'USE_GANTI_DOSEN', 'Magang ini masih berjalan. Ganti dosen pembimbingnya lewat Ganti dosen pembimbing.')
const placeDateOrder = (after: string | null | undefined, before: string | null | undefined) => new AppError(400, 'PLACE_DATE_ORDER',
  `Pilih tanggal ${[after && `setelah ${day(after)}`, before && `sebelum ${day(before)}`].filter(Boolean).join(' dan ')}: tempat magang berurutan menurut tanggal mulainya.`)
const placeAfterEnd = (end: string) => new AppError(400, 'PLACE_DATE_ORDER', `Magang ini berakhir ${day(end)}. Pilih tanggal pada atau sebelum itu, atau perbaiki tanggal berakhirnya dulu.`)
const samePlace = (side: 'sebelum' | 'sesudah') => new AppError(400, 'TEMPAT_SAMA', `Tempat magang ini sama dengan tempat ${side}nya. Bila pindahnya salah, pakai Urungkan pindah.`)
// The Berhenti day is the Cuti or Keluar's (one owner per date): Perbaiki on that status moves it, and the magang's end with it
const berhentiDate = (status: StudentStatus) => new AppError(400, 'BERHENTI_DATE', `Magang ini berhenti karena statusnya ${label(status)}. Ubah tanggal berhentinya lewat Perbaiki pada status ${label(status)} di riwayat status mahasiswa.`)
const notADosen = (name?: string) => new AppError(400, 'NOT_A_LECTURER', name ? `${name} bukan dosen. Pilih dosen lain.` : 'Dosen ini tidak ditemukan. Pilih dosen lain.')

/**
 * The magang locked for Perbaiki, with its places oldest first; undefined once it is gone. The student first, as every
 * magang write locks it, then the magang is read again, since an undo may have removed it.
 */
async function lockMagang(tx: DbOrTx, magangId: string) {
  const [owner] = await tx.select({ profileId: magang.studentProfileId }).from(magang).where(eq(magang.id, magangId))
  if (!owner) return undefined
  await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, owner.profileId)).for('no key update')
  const { status } = await currentPeriod(tx, owner.profileId)
  if (isFinal(status)) throw magangLocked(status)
  const [m] = await tx.select().from(magang).where(eq(magang.id, magangId))
  return m && { m, places: await placesOf(tx, [m.id]) }
}

/**
 * Perbaiki one place: a typo in its Tempat magang or its day, fixed in place with no history line. A day stays between
 * the places around it and not after the magang ended. The first place's day is Mulai, so the Training period that
 * Mulai began moves with it.
 */
export async function fixMagangPlace(placeId: string, patch: { partnerId?: string; startedOn?: string }, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [found] = await tx.select({ magangId: magangPlaces.magangId }).from(magangPlaces).where(eq(magangPlaces.id, placeId))
      const locked = found && (await lockMagang(tx, found.magangId))
      const i = locked ? locked.places.findIndex((x) => x.id === placeId) : -1
      const place = locked?.places[i]
      if (!locked || !place) throw placeNotFound()
      const { m, places } = locked
      // Only what differs counts, so a form sent back as it was writes nothing
      const was = { partnerId: place.partnerId, startedOn: place.startedOn }
      const keys = (['partnerId', 'startedOn'] as const).filter((k) => patch[k] !== undefined && patch[k] !== was[k])
      if (!keys.length) return
      const partnerId = keys.includes('partnerId') ? patch.partnerId : undefined
      const startedOn = keys.includes('startedOn') ? patch.startedOn : undefined
      if (partnerId) {
        await assertPartner(tx, partnerId)
        // Pindah tempat never moves a student to where they are, so a fix doesn't make two places in a row the same
        if (partnerId === places[i - 1]?.partnerId) throw samePlace('sebelum')
        if (partnerId === places[i + 1]?.partnerId) throw samePlace('sesudah')
      }
      if (startedOn) {
        const after = places[i - 1]?.startedOn
        const before = places[i + 1]?.startedOn
        if ((after && startedOn <= after) || (before && startedOn >= before)) throw placeDateOrder(after, before)
        if (m.endedOn && i === places.length - 1 && startedOn > m.endedOn) throw placeAfterEnd(m.endedOn)
      }
      // The first place's day is Mulai, which the Training period Mulai began keeps too: moved on both rows
      const fix = { ...(partnerId && { partnerId }), ...(startedOn && i > 0 && { startedOn }) }
      if (Object.keys(fix).length) await tx.update(magangPlaces).set(fix).where(eq(magangPlaces.id, placeId))
      const periods = startedOn && i === 0 ? await moveMagangDay(tx, m.id, 'mulai', startedOn) : []
      await recordAudit({
        actorId: actor.id, action: 'magang.fixed', entityType: 'student', entityId: m.studentProfileId,
        before: { placeId, ...Object.fromEntries(keys.map((k) => [k, was[k]])) },
        after: { placeId, ...Object.fromEntries(keys.map((k) => [k, patch[k]])), ...(periods.length && { periods }) }, ip: actor.ip,
      }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * Perbaiki a magang that has ended: its end day, which the period that end began moves with (not before the last place
 * began), or its dosen pembimbing, who may since have been switched off. A running magang's dosen changes only through
 * Ganti dosen pembimbing.
 */
export async function fixMagang(magangId: string, patch: { endedOn?: string; supervisorId?: string }, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const locked = await lockMagang(tx, magangId)
      if (!locked) throw magangNotFound()
      const { m } = locked
      const was = { endedOn: m.endedOn, supervisorId: m.supervisorId }
      const keys = (['endedOn', 'supervisorId'] as const).filter((k) => patch[k] !== undefined && patch[k] !== was[k])
      if (!keys.length) return
      const endedOn = keys.includes('endedOn') ? patch.endedOn : undefined
      const supervisorId = keys.includes('supervisorId') ? patch.supervisorId : undefined
      if (supervisorId && !m.endedAs) throw useGantiDosen()
      if (endedOn && !m.endedAs) throw noEndDate()
      if (endedOn) {
        // The period the end began says whose day it is (periodOwner): a Cuti or Keluar's is moved on the status card
        const [ended] = await tx.select({ status: statusPeriods.status, seq: statusPeriods.seq, magangId: statusPeriods.magangId }).from(statusPeriods)
          .where(and(eq(statusPeriods.magangId, m.id), ne(statusPeriods.status, 'training')))
        if (ended && periodOwner(ended, undefined) === 'status') throw berhentiDate(ended.status)
      }
      if (supervisorId) {
        // An ended magang records who supervised it, even someone switched off since; never someone who was no dosen
        const [dosen] = await tx.select({ name: users.name, role: userRoles.role }).from(users)
          .leftJoin(userRoles, and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen'))).where(eq(users.id, supervisorId))
        if (!dosen?.role) throw notADosen(dosen?.name)
        const clash = await pembimbingClash(tx, m.id, supervisorId)
        if (clash) throw new AppError(409, 'DOSEN_SAMA', clash)
        await tx.update(magang).set({ supervisorId, updatedAt: new Date() }).where(eq(magang.id, m.id))
        await clearPembimbingGrade(tx, m.id)
      }
      // The end moves with the period it began, not before the last place began nor after the laporan came in
      const periods = endedOn ? await moveMagangDay(tx, m.id, 'end', endedOn) : []
      await recordAudit({
        actorId: actor.id, action: 'magang.fixed', entityType: 'student', entityId: m.studentProfileId,
        before: { magangId, ...Object.fromEntries(keys.map((k) => [k, was[k]])) },
        after: { magangId, ...Object.fromEntries(keys.map((k) => [k, patch[k]])), ...(periods.length && { periods }) }, ip: actor.ip,
      }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
