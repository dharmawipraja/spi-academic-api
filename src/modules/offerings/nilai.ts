import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Actor, SessionUser } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { Score } from '../magang/nilai.ts'
import { heldRow } from '../students/classes.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { offeringNotFound } from './meetings.ts'
import { COMPONENTS, finalScoreSql, score, scoreKey, weight } from './nilai-math.ts'
import type { Component } from './nilai-math.ts'
import { classOfferings, enrollments } from './schema.ts'
import { assertTeaches } from './service.ts'

// Nilai mata kuliah per kelas kuliah (spec 2026-11-29-nilai-mata-kuliah-design.md): five component scores on each class row

const perComponent = <T>(f: (c: Component) => T) => Object.fromEntries(COMPONENTS.map((c) => [c, f(c)])) as Record<Component, T>
const shape = <T extends z.ZodType>(t: T) => z.object({ kehadiran: t, tugas: t, sikap: t, praktik: t, ujian: t })
const LABEL = { kehadiran: 'Kehadiran', tugas: 'Tugas', sikap: 'Sikap', praktik: 'Praktik', ujian: 'Ujian' } satisfies Record<Component, string>

export const NilaiSheetRow = z.object({
  enrollmentId: z.string(),
  studentProfileId: z.string(),
  nim: z.string(),
  name: z.string(),
  // Left In house mid-term: still on the sheet, marked, and can be graded (D11)
  left: z.boolean(),
  scores: shape(z.number().nullable()),
  // Null while a weighted component is empty ("belum lengkap")
  final: z.number().nullable(),
}).openapi('NilaiSheetRow')
export const NilaiSheet = z.object({
  offeringId: z.string(),
  weights: shape(z.number().int()),
  editable: z.boolean(),
  readOnlyReason: z.string().nullable(),
  rows: z.array(NilaiSheetRow),
}).openapi('NilaiSheet')
export type NilaiSheet = z.infer<typeof NilaiSheet>
export type NilaiSheetRow = z.infer<typeof NilaiSheetRow>

// Only the components sent change; null empties one
export const NilaiSheetInput = z.object({
  rows: z.array(z.object({ enrollmentId: z.uuid(), scores: shape(Score.nullable().optional()).strict() }).strict()).max(500)
    .refine((l) => new Set(l.map((r) => r.enrollmentId)).size === l.length, 'Mahasiswa tidak boleh diulang'),
}).strict().openapi('NilaiSheetInput')
export type NilaiSheetInput = { rows: { enrollmentId: string; scores: Partial<Record<Component, number | null>> }[] }

const num = (v: string | null): number | null => (v === null ? null : Number(v))
const isStaff = (viewer: SessionUser) => viewer.roles.includes('staf_akademik')

/** Why nilai can't be written now (D6, D13), in this order; null when it can */
export function nilaiWriteRefusal(f: { termActive: boolean; termClosed: boolean; cancelled: boolean }, staff: boolean): string | null {
  if (f.cancelled) return 'Kelas kuliah ini dibatalkan. Pulihkan dulu bila ingin mengisi nilainya.'
  // A term not started yet still loses rows when a student leaves (leaveClasses, syncActiveTerm)
  if (!f.termActive && !f.termClosed) return 'Semester ini belum dimulai, jadi nilainya belum bisa diisi.'
  if (f.termClosed && !staff) return 'Semester ini sudah ditutup. Minta Staf Akademik bila ada nilai yang perlu diperbaiki.'
  return null
}

/**
 * The profile ids among `profileIds` whose own entry, or a later entry in its chain (rows whose previous_profile_id points
 * back to it, recursively), is currently Lulus: Luluskan of that entry checked these nilai (D14)
 */
export async function lockedByLulus(tx: DbOrTx, profileIds: string[]): Promise<Set<string>> {
  if (!profileIds.length) return new Set()
  const rows = await tx.execute<{ root: string }>(sql`
    with recursive chain(root, id) as (
      select ${studentProfiles.id}, ${studentProfiles.id} from ${studentProfiles} where ${inArray(studentProfiles.id, profileIds)}
      union all
      select chain.root, p.id from chain join ${studentProfiles} p on p.previous_profile_id = chain.id
    )
    select distinct chain.root from chain join ${currentPeriods} cp on cp.student_profile_id = chain.id where cp.status = 'lulus'`)
  return new Set([...rows].map((r) => r.root))
}

async function sheetOf(tx: DbOrTx, offeringId: string, viewer: SessionUser): Promise<NilaiSheet> {
  const [o] = await tx.select({ cancelledAt: classOfferings.cancelledAt, termActive: terms.isActive, closedAt: terms.closedAt, weights: perComponent(weight) })
    .from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).where(eq(classOfferings.id, offeringId))
  if (!o) throw offeringNotFound()
  const rows = await tx
    .select({ enrollmentId: enrollments.id, studentProfileId: enrollments.studentProfileId, nim: students.nim, name: users.name, leftReason: enrollments.leftReason, scores: perComponent(score), final: finalScoreSql })
    .from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .where(and(eq(enrollments.offeringId, offeringId), heldRow))
    .orderBy(asc(users.name), asc(students.nim))
  const reason = nilaiWriteRefusal({ termActive: o.termActive, termClosed: o.closedAt !== null, cancelled: o.cancelledAt !== null }, isStaff(viewer))
  return {
    offeringId,
    weights: perComponent((c) => o.weights[c] ?? 0),
    editable: reason === null,
    readOnlyReason: reason,
    rows: rows.map((r) => ({
      enrollmentId: r.enrollmentId, studentProfileId: r.studentProfileId, nim: r.nim, name: r.name, left: r.leftReason === 'status',
      scores: perComponent((c) => num(r.scores[c])), final: num(r.final),
    })),
  }
}

/** The nilai sheet of a kelas kuliah: Staf Akademik any, a dosen only one they teach (404 otherwise) */
export async function getNilaiSheet(offeringId: string, viewer: SessionUser): Promise<NilaiSheet> {
  await assertTeaches(db, offeringId, viewer)
  return sheetOf(db, offeringId, viewer)
}

/** Simpan nilai of a kelas kuliah. Takes the rounds lock first, as Luluskan does, so a Lulus never stands on a nilai changed beside it */
export async function saveNilaiSheet(offeringId: string, input: NilaiSheetInput, viewer: SessionUser, actor: Actor): Promise<NilaiSheet> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    return applyNilaiSheet(tx, offeringId, input, viewer, actor)
  })
}

/**
 * One Simpan nilai inside the caller's transaction, which already holds lockRounds. Locks the class row, then its rows;
 * every refusal comes before any write. A value equal to the stored one is no change: no write, no audit, no Lulus check.
 */
export async function applyNilaiSheet(tx: DbOrTx, offeringId: string, input: NilaiSheetInput, viewer: SessionUser, actor: Actor): Promise<NilaiSheet> {
  const [o] = await tx.select({ termId: classOfferings.termId, cancelledAt: classOfferings.cancelledAt, weights: perComponent(weight) })
    .from(classOfferings).where(eq(classOfferings.id, offeringId)).for('update')
  if (!o) throw offeringNotFound()
  await assertTeaches(tx, offeringId, viewer)
  // Read, not locked: updateTermDates locks the term before class rows, so locking it here could deadlock
  const [t] = await tx.select({ isActive: terms.isActive, closedAt: terms.closedAt }).from(terms).where(eq(terms.id, o.termId))
  const refused = nilaiWriteRefusal({ termActive: t.isActive, termClosed: t.closedAt !== null, cancelled: o.cancelledAt !== null }, isStaff(viewer))
  if (refused) throw new AppError(409, 'NILAI_DITUTUP', refused)

  const held = await tx.select({ id: enrollments.id, studentProfileId: enrollments.studentProfileId, scores: perComponent(score) })
    .from(enrollments).where(and(eq(enrollments.offeringId, offeringId), heldRow)).orderBy(asc(enrollments.id)).for('update')
  const byId = new Map(held.map((r) => [r.id, r]))
  if (input.rows.some((r) => !byId.has(r.enrollmentId))) {
    throw new AppError(400, 'NOT_ON_LIST', 'Ada mahasiswa yang tidak terdaftar di kelas kuliah ini. Muat ulang halaman.')
  }
  const sent = (r: NilaiSheetInput['rows'][number]) => COMPONENTS.filter((c) => r.scores[c] !== undefined)
  const unweighted = input.rows.flatMap(sent).find((c) => !o.weights[c])
  if (unweighted) throw new AppError(400, 'KOMPONEN_TIDAK_DINILAI', `${LABEL[unweighted]} tidak dinilai di kelas kuliah ini, jadi tidak bisa diisi.`)

  const changes = input.rows.map((r) => {
    const row = byId.get(r.enrollmentId)!
    const keys = sent(r).filter((c) => r.scores[c] !== num(row.scores[c]))
    return {
      row, keys,
      before: Object.fromEntries(keys.map((c) => [c, num(row.scores[c])])) as Partial<Record<Component, number | null>>,
      after: Object.fromEntries(keys.map((c) => [c, r.scores[c]!])) as Partial<Record<Component, number | null>>,
    }
  }).filter((ch) => ch.keys.length)

  const locked = await lockedByLulus(tx, [...new Set(changes.map((ch) => ch.row.studentProfileId))])
  const lulus = changes.find((ch) => locked.has(ch.row.studentProfileId))
  if (lulus) {
    const [s] = await tx.select({ name: users.name }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(users, eq(users.id, students.userId)).where(eq(studentProfiles.id, lulus.row.studentProfileId))
    throw new AppError(409, 'NILAI_TERKUNCI', `${s.name} sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.`)
  }

  const now = new Date()
  for (const ch of changes) {
    const wanted = { ...perComponent((c) => num(ch.row.scores[c])), ...ch.after }
    // Who scored and when: kept while any score stays, cleared with the last one
    const empty = COMPONENTS.every((c) => wanted[c] === null)
    await tx.update(enrollments).set({
      ...Object.fromEntries(ch.keys.map((c) => [scoreKey(c), ch.after[c]?.toString() ?? null])),
      scoredById: empty ? null : actor.id,
      scoredAt: empty ? null : now,
    }).where(eq(enrollments.id, ch.row.id))
  }
  if (changes.length) {
    await recordAudit({
      actorId: actor.id, action: 'enrollment.nilai_saved', entityType: 'class_offering', entityId: offeringId,
      after: { rows: changes.map((ch) => ({ enrollmentId: ch.row.id, before: ch.before, after: ch.after })) }, ip: actor.ip,
    }, tx)
  }
  return sheetOf(tx, offeringId, viewer)
}
