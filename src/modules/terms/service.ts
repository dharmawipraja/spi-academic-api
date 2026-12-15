import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, max, min, ne, or, sql } from 'drizzle-orm'
import { IsoDay } from '../../lib/openapi.ts'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { classRowsExclusive, classRowsShared } from '../../db/locks.ts'
import { deletable, syncActiveTerm } from '../students/classes.ts'
import { termKindEnum, termStarted, terms } from './schema.ts'
import type { TermKind } from './schema.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance } from '../offerings/schema.ts'
import { syncMeetings } from '../offerings/meetings.ts'
import { COMPONENTS, score } from '../offerings/nilai-math.ts'
import { firstRow } from '../../lib/rows.ts'

// Which semesters are over is read from the active one, so what depends on it waits while none is active
export const noActiveTerm = (message: string) => new AppError(409, 'NO_ACTIVE_TERM', message)

export const Term = z
  .object({
    id: z.string(), academicYear: z.number().int(), kind: z.enum(termKindEnum.enumValues), name: z.string(), isActive: z.boolean(),
    startsOn: IsoDay.nullable(), endsOn: IsoDay.nullable(),
    // Closed by Tutup semester (or by Mulai of a later one it skipped): its classes and rosters are history and can't change
    closed: z.boolean(),
  })
  .openapi('Term')
export type Term = z.infer<typeof Term>

const notFound = () => new AppError(404, 'TERM_NOT_FOUND', 'Semester tidak ditemukan')
const exists = () => new AppError(409, 'TERM_EXISTS', 'Semester ini sudah ada')

// The active semester, share-locked until the transaction ends, so it stays active while a run depends on it. A read
// that waited on an Aktifkan finds the old row no longer active and can't see the new one yet (Postgres re-checks the
// locked row only), so one more read, with a fresh snapshot, sees the semester that was just activated.
export async function lockActiveTerm(tx: DbOrTx): Promise<typeof terms.$inferSelect | undefined> {
  await classRowsShared(tx)
  const read = () => tx.select().from(terms).where(eq(terms.isActive, true)).for('share')
  const [active] = await read()
  return active ?? (await read())[0]
}

/** The usual days of a term, which the Semester form suggests: Ganjil August to January, Genap February to July */
export const usualTermDates = (academicYear: number, kind: TermKind) => kind === 'ganjil'
  ? { startsOn: `${academicYear}-08-01`, endsOn: `${academicYear + 1}-01-31` }
  : { startsOn: `${academicYear + 1}-02-01`, endsOn: `${academicYear + 1}-07-31` }

// Terms in time order: ganjil comes before genap of the same academic year
export const termRank = (t: { academicYear: number; kind: string }): number => t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0)

export const termView = (r: typeof terms.$inferSelect): Term => ({
  id: r.id,
  academicYear: r.academicYear,
  kind: r.kind,
  name: `${r.kind === 'ganjil' ? 'Ganjil' : 'Genap'} ${r.academicYear}/${r.academicYear + 1}`,
  isActive: r.isActive,
  startsOn: r.startsOn,
  endsOn: r.endsOn,
  closed: r.closedAt !== null,
})

const nameOf = (r: { academicYear: number; kind: string }) => termView({ ...r, kind: r.kind as TermKind } as typeof terms.$inferSelect).name

/** Refuses a change to the classes of a closed semester (the owner, 2026-11-20: no corrections to past rosters for now). The caller holds classRowsShared (or the term row) first, so Tutup semester cannot commit between this read and its write. */
export async function assertTermOpen(tx: DbOrTx, termId: string): Promise<void> {
  const [t] = await tx.select({ academicYear: terms.academicYear, kind: terms.kind, closedAt: terms.closedAt }).from(terms).where(eq(terms.id, termId))
  if (t?.closedAt) throw new AppError(409, 'TERM_CLOSED', `Semester ${nameOf(t)} sudah lewat, jadi kelas kuliah dan mahasiswanya tidak bisa diubah lagi.`)
}

// Year descending, then genap before ganjil (enum order is ganjil, genap)
// Nama sorts as Ganjil then Genap within a year, as it reads
export const TERM_SORTS = ['name', 'startsOn'] as const
const SORT_COLUMNS = { name: [terms.academicYear, terms.kind], startsOn: terms.startsOn }

export async function listTerms(q: { page: number; pageSize: number; sort?: (typeof TERM_SORTS)[number]; dir?: 'asc' | 'desc' }) {
  const { total } = firstRow(await db.select({ total: count() }).from(terms))
  const rows = await db.select().from(terms).orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), desc(terms.academicYear), desc(terms.kind)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(termView), page: q.page, pageSize: q.pageSize, total }
}

// At most a year (366 days on), so a mistyped year can't turn every weekly jadwal into thousands of meetings. A ganjil
// starts in its academic year and a genap in the next (termRank orders them so), and no two terms share a day: meeting
// head to tail (31 Jan, 1 Feb) is fine. Run under classRowsExclusive, so two saves can't both pass the overlap check.
// Ubah tanggal passes the stored dates: data from before these rules may break them, and a save is refused only for what
// it changes (the start's year when the start moves, a term it newly overlaps), so such a term's dates never get stuck.
const MAX_TERM_DAYS = 366
async function assertTermDates(tx: DbOrTx, t: { id?: string; academicYear: number; kind: TermKind }, d: { startsOn: string; endsOn: string }, stored?: { startsOn: string | null; endsOn: string | null }): Promise<void> {
  if (d.endsOn <= d.startsOn) throw new AppError(400, 'TERM_DATES', 'Tanggal selesai harus setelah tanggal mulai')
  if (Date.parse(d.endsOn) - Date.parse(d.startsOn) > MAX_TERM_DAYS * 24 * 60 * 60 * 1000) throw new AppError(400, 'TERM_DATES', 'Satu semester paling lama satu tahun. Periksa tahun tanggal selesai.')
  const year = t.kind === 'ganjil' ? t.academicYear : t.academicYear + 1
  if (d.startsOn !== stored?.startsOn && Number(d.startsOn.slice(0, 4)) !== year) throw new AppError(400, 'TERM_DATES', `Semester ${nameOf(t)} mulai di tahun ${year}. Periksa tahun tanggal mulai.`)
  const old = stored?.startsOn && stored.endsOn ? stored as { startsOn: string; endsOn: string } : undefined
  const [other] = await tx.select().from(terms)
    .where(and(t.id ? ne(terms.id, t.id) : undefined, lte(terms.startsOn, d.endsOn), gte(terms.endsOn, d.startsOn),
      old ? or(gt(terms.startsOn, old.endsOn), lt(terms.endsOn, old.startsOn)) : undefined)).orderBy(terms.startsOn).limit(1)
  if (other) throw new AppError(400, 'TERM_DATES', `Tanggalnya bertumpuk dengan semester ${termView(other).name} (${formatTanggal(other.startsOn!)} sampai ${formatTanggal(other.endsOn!)}).`)
}

export async function createTerm(input: { academicYear: number; kind: TermKind; startsOn: string; endsOn: string }, actor: Actor): Promise<Term> {
  try {
    return await db.transaction(async (tx) => {
      // As Ubah tanggal and Mulai: one at a time, so the date and rank checks see every other term
      await classRowsExclusive(tx)
      const all = await tx.select().from(terms)
      // The same semester again overlaps itself: say what it is
      if (all.some((t) => t.academicYear === input.academicYear && t.kind === input.kind)) throw exists()
      await assertTermDates(tx, input, input)
      // Mulai refuses it (TERM_OLDER) and Hapus once it has classes: made now, it would be a dead end
      if (all.some((t) => termStarted(t) && termRank(t) > termRank(input))) {
        throw new AppError(409, 'TERM_OLDER', `Semester ${nameOf(input)} lebih lama dari semester yang sudah berjalan, jadi tidak bisa dibuat.`)
      }
      const row = firstRow(await tx.insert(terms).values(input).returning())
      await recordAudit({ actorId: actor.id, action: 'term.created', entityType: 'term', entityId: row.id, after: input, ip: actor.ip }, tx)
      return termView(row)
    })
  } catch (err) {
    throw pgError(err).code === '23505' ? exists() : err
  }
}

export async function updateTermDates(id: string, input: { startsOn: string; endsOn: string }, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    // As Tutup: class rows first, so an enrolment (class row, then the term row by its foreign key) can't deadlock with this
    await classRowsExclusive(tx)
    const [row] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
    if (!row) throw notFound()
    await assertTermOpen(tx, id)
    await assertTermDates(tx, row, input, row)
    // Class rows made by Buat kelas kuliah are on every list from startsOn: a later start would drop them off meetings already held
    if (termStarted(row) && row.startsOn && input.startsOn > row.startsOn) {
      const today = witaDate(new Date())
      if (row.startsOn <= today && input.startsOn > today) throw new AppError(400, 'TERM_STARTED', 'Semester ini sudah berjalan, jadi tanggal mulainya tidak bisa diundur melewati hari ini.')
      // A meeting gone by stays where it is (syncMeetings only removes ones to come), so its list would lose them too
      const [past] = await tx.select({ date: min(classMeetings.date) }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
        .where(and(eq(classOfferings.termId, id), isNull(classOfferings.cancelledAt), isNull(classMeetings.cancelledReason), lte(classMeetings.date, today)))
      if (past?.date && input.startsOn > past.date) throw new AppError(400, 'TERM_STARTED', `Pertemuan ${formatTanggal(past.date)} sudah lewat, jadi tanggal mulai semester paling lambat hari itu. Batalkan dulu pertemuan yang tidak jadi diadakan.`)
      const [first] = await tx.select({ date: min(classMeetings.date) }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
        .innerJoin(meetingAttendance, eq(meetingAttendance.meetingId, classMeetings.id)).where(eq(classOfferings.termId, id))
      if (first?.date && input.startsOn > first.date) throw new AppError(400, 'TERM_STARTED', `Sudah ada absensi pertemuan ${formatTanggal(first.date)}, jadi tanggal mulai semester paling lambat hari itu.`)
    }
    // Its twin for the end (SAK-74): a meeting held, or one with absensi, past a new end would sit outside the semester,
    // where it can't be changed, deleted or moved back
    if (termStarted(row) && row.endsOn && input.endsOn < row.endsOn) {
      const today = witaDate(new Date())
      const [held] = await tx.select({ date: max(classMeetings.date) }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
        .where(and(eq(classOfferings.termId, id), isNull(classOfferings.cancelledAt), isNull(classMeetings.cancelledReason), lte(classMeetings.date, today)))
      if (held?.date && input.endsOn < held.date) throw new AppError(400, 'TERM_STARTED', `Pertemuan ${formatTanggal(held.date)} sudah lewat, jadi tanggal selesai semester paling awal hari itu. Batalkan dulu pertemuan yang tidak jadi diadakan.`)
      const [last] = await tx.select({ date: max(classMeetings.date) }).from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
        .innerJoin(meetingAttendance, eq(meetingAttendance.meetingId, classMeetings.id)).where(eq(classOfferings.termId, id))
      if (last?.date && input.endsOn < last.date) throw new AppError(400, 'TERM_STARTED', `Sudah ada absensi pertemuan ${formatTanggal(last.date)}, jadi tanggal selesai semester paling awal hari itu.`)
    }
    const updated = firstRow(await tx.update(terms).set({ ...input, updatedAt: new Date() }).where(eq(terms.id, id)).returning())
    await recordAudit({ actorId: actor.id, action: 'term.dates_changed', entityType: 'term', entityId: id, before: { startsOn: row.startsOn, endsOn: row.endsOn }, after: input, ip: actor.ip }, tx)
    // Every live mata kuliah's meetings follow the new dates; locked in id order, as the class writes lock one row each
    const live = await tx.select({ id: classOfferings.id }).from(classOfferings).where(and(eq(classOfferings.termId, id), isNull(classOfferings.cancelledAt))).orderBy(classOfferings.id).for('update')
    for (const o of live) await syncMeetings(tx, o.id, actor)
    return termView(updated)
  })
}

export async function activateTerm(id: string, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    // First the class-rows lock, exclusive, so no status change or kelas move reads the active term mid-switch; then
    // every term, in one order: the closed marks below read and write them all
    await classRowsExclusive(tx)
    const all = await tx.select().from(terms).orderBy(terms.id).for('update')
    const target = all.find((t) => t.id === id)
    if (!target) throw notFound()
    const active = all.find((t) => t.isActive)
    if (target.isActive) return termView(target)
    // Time only moves forward: a term older than the active one or one already closed is history (closed first, it names the reason)
    if (target.closedAt) throw new AppError(409, 'TERM_CLOSED', `Semester ${termView(target).name} sudah lewat dan tidak bisa dimulai lagi.`)
    // A started term (it may hold nilai) never ranks after the active one: students/classes.ts treats later terms as not started
    if (all.some((t) => termStarted(t) && termRank(t) > termRank(target))) {
      throw new AppError(409, 'TERM_OLDER', `Semester ${termView(target).name} lebih lama dari semester yang sudah berjalan, jadi tidak bisa dimulai.`)
    }
    if (active && !active.closedAt) throw new AppError(409, 'TERM_NOT_CLOSED', `Semester ${termView(active).name} masih berjalan. Tutup semester itu dulu, lalu mulai semester baru.`)
    // Deactivate first: terms_one_active is checked per statement
    await tx.update(terms).set({ isActive: false, updatedAt: new Date() }).where(eq(terms.isActive, true))
    // Every earlier term is now history. One skipped, never started (started_at is set by Mulai only), first drops the rows
    // that can never hold nilai: closed, it would count as started and they would block Luluskan
    const earlier = all.filter((t) => termRank(t) < termRank(target) && !t.closedAt).map((t) => t.id)
    const skipped = all.filter((t) => earlier.includes(t.id) && !t.isActive && t.startedAt === null).map((t) => t.id)
    const dropped = skipped.length ? (await tx.delete(enrollments).where(and(inArray(enrollments.termId, skipped), deletable)).returning({ id: enrollments.id })).length : 0
    for (const tid of earlier) await tx.update(terms).set({ closedAt: new Date(), updatedAt: new Date() }).where(and(eq(terms.id, tid), isNull(terms.closedAt)))
    // started_at: the first Mulai only (a started term may hold nilai)
    const row = firstRow(await tx.update(terms).set({ isActive: true, startedAt: target.startedAt ?? new Date(), updatedAt: new Date() }).where(eq(terms.id, id)).returning())
    // What the catch-up changed goes in the activation's audit row (enrollment changes are audited, spec §8)
    const synced = await syncActiveTerm(tx)
    await recordAudit({ actorId: actor.id, action: 'term.activated', entityType: 'term', entityId: id, before: { activeTermId: active?.id ?? null }, after: { activeTermId: id, ...(synced.classesLeft && { classesLeft: synced.classesLeft }), ...(synced.classesJoined && { classesJoined: synced.classesJoined }), ...(dropped && { classesDropped: dropped }) }, ip: actor.ip }, tx)
    return termView(row)
  })
}

// Tutup semester: the running term's classes and rosters freeze (D7); it stays the active one until Mulai of the next
export async function closeTerm(id: string, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    // Same order as activateTerm: class rows first, then the term row
    await classRowsExclusive(tx)
    const [target] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
    if (!target) throw notFound()
    if (!target.isActive) throw new AppError(409, 'TERM_NOT_ACTIVE', 'Hanya semester yang sedang berjalan yang bisa ditutup.')
    if (target.closedAt) return termView(target)
    const row = firstRow(await tx.update(terms).set({ closedAt: new Date(), updatedAt: new Date() }).where(eq(terms.id, id)).returning())
    await recordAudit({ actorId: actor.id, action: 'term.closed', entityType: 'term', entityId: id, before: { closedAt: null }, after: { closedAt: row.closedAt }, ip: actor.ip }, tx)
    return termView(row)
  })
}

/**
 * Buka lagi (owner, 2026-12-09, Admin Sistem): a Tutup pressed too early is undone while the semester is still the active
 * one. What happened while it was closed is caught up as Mulai catches up (syncActiveTerm): those who left In house are
 * marked, Lulus and Lanjut program included, and new kelas members join. A kelas move is not replayed: while an In house
 * student holding classes this semester moved kelas meanwhile, it is refused with their names (KELAS_BERUBAH). The 14-day
 * nilai days start again at the next Tutup.
 */
export async function reopenTerm(id: string, actor: Actor): Promise<Term> {
  return db.transaction(async (tx) => {
    // Same order as Tutup: class rows first, then the term row
    await classRowsExclusive(tx)
    const [target] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
    if (!target) throw notFound()
    if (!target.isActive) throw new AppError(409, 'TERM_NOT_ACTIVE', 'Hanya semester yang sedang berjalan yang bisa dibuka lagi. Semester yang sudah diganti dengan Mulai tetap ditutup.')
    if (!target.closedAt) return termView(target)
    // The kelas an In house student holding classes here is in now, against the one they were in at Tutup
    const closedAt = target.closedAt.toISOString()
    const moved = [...(await tx.execute(sql`select s.nim from student_profiles p join students s on s.id = p.student_id
      join current_periods cp on cp.student_profile_id = p.id and cp.status = 'in_house'
      where exists (select 1 from enrollments e where e.student_profile_id = p.id and e.term_id = ${id})
      and (select m.cohort_id from cohort_memberships m where m.student_profile_id = p.id and m.ended_at is null)
        is distinct from (select m.cohort_id from cohort_memberships m where m.student_profile_id = p.id
          and m.started_at <= ${closedAt}::timestamptz and (m.ended_at is null or m.ended_at > ${closedAt}::timestamptz))
      order by s.nim`))].map((r) => r.nim as string)
    if (moved.length) {
      throw new AppError(409, 'KELAS_BERUBAH', `Kelas ${moved.length} mahasiswa berubah sejak semester ditutup (${moved.join(', ')}), jadi semester ini tidak bisa dibuka lagi. Kembalikan mereka ke kelas sebelumnya dulu, buka lagi, lalu pindahkan lagi.`, { nims: moved })
    }
    const row = firstRow(await tx.update(terms).set({ closedAt: null, updatedAt: new Date() }).where(eq(terms.id, id)).returning())
    const synced = await syncActiveTerm(tx)
    await recordAudit({ actorId: actor.id, action: 'term.reopened', entityType: 'term', entityId: id, before: { closedAt: target.closedAt }, after: { closedAt: null, ...(synced.classesLeft && { classesLeft: synced.classesLeft }), ...(synced.classesJoined && { classesJoined: synced.classesJoined }) }, ip: actor.ip }, tx)
    return termView(row)
  })
}

export async function deleteTerm(id: string, actor: Actor): Promise<void> {
  const inUse = (message = 'Semester sudah memiliki kelas kuliah') => new AppError(409, 'TERM_IN_USE', message)
  try {
    await db.transaction(async (tx) => {
      // Exclusive, as Tutup: no Pulihkan, Buat kelas kuliah or absensi lands between the checks and the delete
      await classRowsExclusive(tx)
      const [row] = await tx.select().from(terms).where(eq(terms.id, id)).for('update')
      if (!row) throw notFound()
      if (row.isActive) throw new AppError(400, 'TERM_ACTIVE', 'Semester aktif tidak dapat dihapus')
      // A semester that ran stays, classes or not: Luluskan reads the first one run here (R2)
      if (termStarted(row)) throw inUse(`Semester ${termView(row).name} sudah pernah dimulai, jadi tidak bisa dihapus.`)
      // A semester made by mistake that never started goes with its classes once every one is cancelled and none holds
      // absensi or nilai (as Buat kelas kuliah replaces a cancelled run); the cascade takes their rows, jadwal and meetings
      const classes = await tx.select({ id: classOfferings.id, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.termId, id))
      if (classes.length) {
        if (classes.some((c) => !c.cancelledAt)) throw inUse('Semester ini masih punya kelas kuliah yang belum dibatalkan. Batalkan semuanya dulu bila semester ini memang salah dibuat.')
        const ids = classes.map((c) => c.id)
        const [filled] = await tx.select({ id: meetingAttendance.meetingId }).from(meetingAttendance).innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).where(inArray(classMeetings.offeringId, ids)).limit(1)
        const [scored] = await tx.select({ id: enrollments.id }).from(enrollments).where(and(inArray(enrollments.offeringId, ids), or(...COMPONENTS.map((k) => isNotNull(score(k)))))).limit(1)
        if (filled) throw inUse('Kelas kuliah semester ini sudah ada absensinya, jadi semester ini tidak bisa dihapus.')
        if (scored) throw inUse('Kelas kuliah semester ini sudah ada nilainya, jadi semester ini tidak bisa dihapus.')
        await tx.delete(classOfferings).where(eq(classOfferings.termId, id))
      }
      await tx.delete(terms).where(eq(terms.id, id))
      await recordAudit({ actorId: actor.id, action: 'term.deleted', entityType: 'term', entityId: id, before: termView(row), ...(classes.length && { after: { classesDeleted: classes.length } }), ip: actor.ip }, tx)
    })
  } catch (err) {
    throw pgError(err).code === '23503' ? inUse() : err
  }
}
