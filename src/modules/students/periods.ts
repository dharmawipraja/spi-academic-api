import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { magang, magangPlaces } from '../magang/schema.ts'
import { insertMagang, runningOf } from '../magang/service.ts'
import { partners } from '../partners/schema.ts'
import { CURRENT_STATUSES, statusPeriods, studentProfiles } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { beforePlaceStart, isAway, isFinal, mapPgError, selectSummaries, summaries } from './service.ts'
import type { StudentSummary } from './service.ts'
import { followStatus, moveLeftDay } from './classes.ts'
import { firstRow } from '../../lib/rows.ts'

export type Period = { id: string; seq: number; status: StudentStatus; startedOn: string | null; reason: string | null; magangId: string | null }

const columns = { id: statusPeriods.id, seq: statusPeriods.seq, status: statusPeriods.status, startedOn: statusPeriods.startedOn, reason: statusPeriods.reason, magangId: statusPeriods.magangId }
const FLOOR = '2000-01-01'

// Names both ends, so staff know which day to pick; `to` null means today
export const periodDate = (from: string | null, to: string | null) =>
  new AppError(400, 'PERIOD_DATE', `Pilih tanggal antara ${formatTanggal(from ?? FLOOR)} dan ${to ? formatTanggal(to) : 'hari ini'}: status mahasiswa ini tercatat berurutan menurut tanggal.`)
const periodNotFound = () => new AppError(404, 'PERIOD_NOT_FOUND', 'Status ini tidak ada di riwayat status mahasiswa. Muat ulang halamannya.')
const periodLocked = () => new AppError(400, 'PERIOD_LOCKED', 'Riwayat status yang sudah Lulus atau Naik program tidak diperbaiki lagi. Bila langkahnya salah, urungkan lalu ulangi.')
const fromMagang = () => new AppError(400, 'PERIOD_FROM_MAGANG', 'Tanggal ini dicatat lewat magang. Ubah lewat Perbaiki di bagian Magang mahasiswa.')
const reasonNotKept = () => new AppError(400, 'PERIOD_REASON', 'Alasan hanya untuk Cuti dan Keluar. Kosongkan alasannya, lalu simpan lagi.')

/** The entry's periods, newest first */
export const periodsOf = (tx: DbOrTx, profileId: string): Promise<Period[]> =>
  tx.select(columns).from(statusPeriods).where(eq(statusPeriods.studentProfileId, profileId)).orderBy(desc(statusPeriods.seq))

/** The entry's current period. Callers lock the profile row first, then read this in its own statement. */
export async function currentPeriod(tx: DbOrTx, profileId: string): Promise<Period> {
  const [p] = await tx.select(columns).from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, profileId), eq(statusPeriods.current, true)))
  if (!p) throw new Error(`entry ${profileId} has no current status period`)
  return p
}

/** A new entry's first period. Only the import may leave its day unknown. */
export async function firstPeriod(tx: DbOrTx, profileId: string, studentId: string, p: { status: StudentStatus; startedOn: string | null; reason?: string | null; magangId?: string | null }): Promise<void> {
  await tx.insert(statusPeriods).values({ studentProfileId: profileId, studentId, seq: 1, status: p.status, startedOn: p.startedOn, reason: p.reason ?? null, current: true, magangId: p.magangId ?? null })
}

// How leaving Training ends its magang: back from the tempat magang, or stopped by Cuti or Keluar
const endOf = (to: StudentStatus): 'kembali' | 'berhenti' => {
  if (to === 'in_house' || to === 'lulus') return 'kembali'
  if (isAway(to)) return 'berhenti'
  throw new Error(`no step leaves Training for ${to}`)
}

/**
 * A step on the entry's history: a new current period from `startedOn`, which may be the current one's day but not
 * earlier, and not after `today` (the WITA day of a `now` the caller was given). A magang step writes the magang's copy
 * of that day with it, tied by status_periods.magang_id (src/db/invariants.ts): Training starts a magang at `magang`'s
 * place under its dosen pembimbing; leaving Training ends the running magang that day, as Kembali for In house or Lulus
 * and as Berhenti for Cuti or Keluar, not before its current place began. Training made without a magang (some test
 * setups) leaves with none to end.
 */
// `actor` is who made the step, for the audit row of the classes that follow it
export async function addStep(tx: DbOrTx, profileId: string, p: { status: StudentStatus; startedOn: string; reason?: string | null; magang?: { supervisorId: string; partnerId: string }; actor?: Actor }, today = witaDate(new Date())): Promise<Period> {
  const cur = firstRow(await tx.select({ ...columns, studentId: statusPeriods.studentId }).from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, profileId), eq(statusPeriods.current, true))))
  const running = cur.status === 'training' ? (await runningOf(tx, [profileId])).get(profileId) : undefined
  // The place first: it began on or after the period, so this names the later day
  if (running?.place.startedOn && p.startedOn < running.place.startedOn) throw beforePlaceStart({ ...running.place, startedOn: running.place.startedOn }, 'sekarang')
  if (p.startedOn < (cur.startedOn ?? FLOOR) || p.startedOn > today) throw periodDate(cur.startedOn, null)
  let magangId: string | null = null
  if (p.status === 'training') {
    if (!p.magang) throw new Error(`entry ${profileId}: Training starts with a magang`)
    magangId = await insertMagang(tx, { profileId, supervisorId: p.magang.supervisorId, partnerId: p.magang.partnerId, startedOn: p.startedOn })
  } else if (running) {
    await tx.update(magang).set({ endedOn: p.startedOn, endedAs: endOf(p.status), updatedAt: new Date() }).where(eq(magang.id, running.id))
    magangId = running.id
  }
  // The old one first: one current period per entry, and one studying entry per student
  await tx.update(statusPeriods).set({ current: false }).where(eq(statusPeriods.id, cur.id))
  const row = firstRow(await tx.insert(statusPeriods)
    .values({ studentProfileId: profileId, studentId: cur.studentId, seq: cur.seq + 1, status: p.status, startedOn: p.startedOn, reason: p.reason ?? null, current: true, magangId })
    .returning(columns))
  await followStatus(tx, profileId, cur.status, p.status, p.actor)
  return row
}

/** A rule that refuses Ubah status for one entry. The form throws it and bulk Ubah status skips by it, each in its own words. */
export type StatusRefusal = 'STATUS_LOCKED' | 'SEDANG_MAGANG' | 'ANOTHER_PROFILE_ACTIVE' | 'BEFORE_MAGANG_START' | 'PERIOD_DATE'

/**
 * The rule that refuses changing this entry to `to` from `on` through Ubah status, or null: the one check the form, bulk
 * Ubah status and its preview share. `studyingElsewhere`: another entry of the student is In house, Training or Cuti. A
 * Training student's place began on or after the period, so the place's day is checked first and names the later day.
 * Training as a target is refused by each caller (Mulai magang); addStep keeps its own checks as a guard.
 */
export function statusRefusal(e: { status: StudentStatus; statusSince: string | null; placeSince: string | null }, to: StudentStatus, on: string, studyingElsewhere: boolean): StatusRefusal | null {
  if (isFinal(e.status)) return 'STATUS_LOCKED'
  if (e.status === 'training' && to === 'in_house') return 'SEDANG_MAGANG'
  if (studyingElsewhere && CURRENT_STATUSES.includes(to)) return 'ANOTHER_PROFILE_ACTIVE'
  if (e.status === 'training' && e.placeSince && on < e.placeSince) return 'BEFORE_MAGANG_START'
  if (e.statusSince && on < e.statusSince) return 'PERIOD_DATE'
  return null
}

/** Urungkan: the latest period goes and the one before it is current again. Callers make sure there is one before it. */
export async function removeLatestPeriod(tx: DbOrTx, profileId: string, actor?: Actor): Promise<{ removed: Period; current: Period }> {
  const [removed, current] = await periodsOf(tx, profileId)
  if (!removed) throw new Error(`entry ${profileId} has no status period`)
  if (!current) throw new Error(`entry ${profileId} has only one status period`)
  // When a Lulus was made: the kelas membership it ended is the one ended since (followStatus)
  const { createdAt } = firstRow(await tx.delete(statusPeriods).where(eq(statusPeriods.id, removed.id)).returning({ createdAt: statusPeriods.createdAt }))
  await tx.update(statusPeriods).set({ current: true }).where(eq(statusPeriods.id, current.id))
  await followStatus(tx, profileId, removed.status, current.status, actor, createdAt)
  return { removed, current }
}

/** The day an entry's earlier entry ended (its current period: Naik program or Lulus), or null for a first entry */
async function earlierEntryEnd(tx: DbOrTx, profileId: string): Promise<string | null> {
  const [r] = await tx.select({ startedOn: statusPeriods.startedOn }).from(studentProfiles)
    .innerJoin(statusPeriods, and(eq(statusPeriods.studentProfileId, studentProfiles.previousProfileId), eq(statusPeriods.current, true)))
    .where(eq(studentProfiles.id, profileId))
  return r?.startedOn ?? null
}

/** Moves a period's day, between its neighbours' days (either may be the same day) and not after today */
async function fixPeriodStart(tx: DbOrTx, periodId: string, startedOn: string): Promise<void> {
  const p = firstRow(await tx.select({ profileId: statusPeriods.studentProfileId, seq: statusPeriods.seq }).from(statusPeriods).where(eq(statusPeriods.id, periodId)))
  const near = await tx.select({ seq: statusPeriods.seq, startedOn: statusPeriods.startedOn }).from(statusPeriods)
    .where(and(eq(statusPeriods.studentProfileId, p.profileId), inArray(statusPeriods.seq, [p.seq - 1, p.seq + 1])))
  // An entry's first period starts on or after the day its earlier entry ended (Naik program or Lulus), as Lanjut program
  // made it (SAK-82); the earlier entry's current period is that day
  const from = near.find((n) => n.seq < p.seq)?.startedOn ?? (p.seq === 1 ? await earlierEntryEnd(tx, p.profileId) : null)
  const to = near.find((n) => n.seq > p.seq)?.startedOn ?? null
  if (startedOn < (from ?? FLOOR) || startedOn > (to ?? witaDate(new Date()))) throw periodDate(from, to)
  await tx.update(statusPeriods).set({ startedOn }).where(eq(statusPeriods.id, periodId))
  await moveLeftDay(tx, p.profileId, p.seq, startedOn)
}

const laporanBeforeEnd = (on: string) => new AppError(400, 'LAPORAN_BEFORE_END', `Laporan akhirnya diterima ${formatTanggal(on)}. Pilih tanggal kembali pada atau sebelum itu.`)

/**
 * Moves a day a magang shares with a status period (src/db/invariants.ts) on both rows: its Mulai, the first place's day,
 * with the Training period Mulai began, or its end with the period the end began. An end stays on or after its last place
 * began and on or before its laporan came in, checked first since they name the later day; the period stays between its
 * neighbours. Returns the period moved, for the audit row: none when the import made the magang without one.
 */
export async function moveMagangDay(tx: DbOrTx, magangId: string, which: 'mulai' | 'end', to: string): Promise<{ id: string; from: string | null; to: string }[]> {
  const places = tx.select({ id: magangPlaces.id, name: partners.name, startedOn: magangPlaces.startedOn }).from(magangPlaces)
    .innerJoin(partners, eq(partners.id, magangPlaces.partnerId)).where(eq(magangPlaces.magangId, magangId))
  if (which === 'end') {
    const [last] = await places.orderBy(sql`${magangPlaces.startedOn} desc nulls last`).limit(1)
    if (last?.startedOn && to < last.startedOn) throw beforePlaceStart({ name: last.name, startedOn: last.startedOn }, 'yang terakhir')
    const m = firstRow(await tx.select({ laporanReceivedOn: magang.laporanReceivedOn }).from(magang).where(eq(magang.id, magangId)))
    if (m.laporanReceivedOn && to > m.laporanReceivedOn) throw laporanBeforeEnd(m.laporanReceivedOn)
    await tx.update(magang).set({ endedOn: to, updatedAt: new Date() }).where(eq(magang.id, magangId))
  } else {
    const first = firstRow(await places.orderBy(sql`${magangPlaces.startedOn} asc nulls first`).limit(1))
    await tx.update(magangPlaces).set({ startedOn: to }).where(eq(magangPlaces.id, first.id))
  }
  const [period] = await tx.select({ id: statusPeriods.id, startedOn: statusPeriods.startedOn }).from(statusPeriods)
    .where(and(eq(statusPeriods.magangId, magangId), which === 'mulai' ? eq(statusPeriods.status, 'training') : ne(statusPeriods.status, 'training')))
  if (!period || period.startedOn === to) return []
  await fixPeriodStart(tx, period.id, to)
  return [{ id: period.id, from: period.startedOn, to }]
}

type Row = { status: StudentStatus; seq: number; magangId: string | null }
/**
 * One owner per date (spec §4): whose Perbaiki moves this period's day. Ubah status owns Cuti and Keluar (and so the end
 * of a magang one of them stopped), an In house after one of them, and an entry's first period, all on the status card.
 * A magang step owns the rest (Mulai, Kembali, the laporan), moved on the magang card. `before` is the period before it.
 */
export function periodOwner(p: Row, before: { status: StudentStatus } | undefined): 'status' | 'magang' {
  if (isAway(p.status)) return 'status'
  return !p.magangId && (p.seq === 1 || (!!before && isAway(before.status))) ? 'status' : 'magang'
}

/**
 * Why Perbaiki on the status card can't move this period, or null when it can (periodOwner). A Lulus or Naik program
 * entry is closed, as its magang is (MAGANG_LOCKED), so none of its periods moves.
 */
export function fixRefusal(p: Row, before: { status: StudentStatus } | undefined, current: { status: StudentStatus }): AppError | null {
  if (isFinal(current.status)) return periodLocked()
  return periodOwner(p, before) === 'status' ? null : fromMagang()
}

/**
 * Perbaiki one period of the entry: its day, and the reason of a Cuti or Keluar. A Cuti or Keluar that stopped a magang
 * moves that magang's end with it. Returns what changed, or null when nothing did.
 */
export async function fixPeriod(tx: DbOrTx, profileId: string, periodId: string, fix: { startedOn?: string; reason?: string }) {
  const [p] = await tx.select(columns).from(statusPeriods).where(and(eq(statusPeriods.id, periodId), eq(statusPeriods.studentProfileId, profileId)))
  if (!p) throw periodNotFound()
  const [before] = await tx.select({ status: statusPeriods.status }).from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, profileId), eq(statusPeriods.seq, p.seq - 1)))
  const refused = fixRefusal(p, before, await currentPeriod(tx, profileId))
  if (refused) throw refused
  if (fix.reason !== undefined && !isAway(p.status)) throw reasonNotKept()
  const startedOn = fix.startedOn !== undefined && fix.startedOn !== p.startedOn ? fix.startedOn : undefined
  const reason = fix.reason !== undefined && fix.reason !== p.reason ? fix.reason : undefined
  if (startedOn === undefined && reason === undefined) return null
  if (startedOn !== undefined) {
    // A Cuti or Keluar that stopped a magang moves that magang's end with it
    if (p.magangId) await moveMagangDay(tx, p.magangId, p.status === 'training' ? 'mulai' : 'end', startedOn)
    else await fixPeriodStart(tx, periodId, startedOn)
  }
  if (reason !== undefined) await tx.update(statusPeriods).set({ reason }).where(eq(statusPeriods.id, periodId))
  const changed = { ...(startedOn !== undefined && { startedOn }), ...(reason !== undefined && { reason }) }
  return { before: Object.fromEntries(Object.keys(changed).map((k) => [k, p[k as keyof typeof changed]])), after: changed }
}

/** Perbaiki on the status card (PATCH /api/students/{id}/periods/{periodId}) */
export async function fixStudentPeriod(profileId: string, periodId: string, fix: { startedOn?: string; reason?: string }, actor: Actor): Promise<StudentSummary> {
  try {
    return await db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
      if (!locked) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
      const changed = await fixPeriod(tx, profileId, periodId, fix)
      if (changed) {
        await recordAudit({ actorId: actor.id, action: 'student.period_fixed', entityType: 'student', entityId: profileId, before: { periodId, ...changed.before }, after: { periodId, ...changed.after }, ip: actor.ip }, tx)
      }
      return firstRow(summaries(await selectSummaries(tx).where(eq(studentProfiles.id, profileId))))
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
