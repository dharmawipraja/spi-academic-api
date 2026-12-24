import { z } from '@hono/zod-openapi'
import { IsoInstant } from '../../lib/openapi.ts'
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import { AppError } from '../../lib/errors.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { importFailed, parseRows, writeSheet } from '../../lib/spreadsheet.ts'
import { witaDate, witaDayStart } from '../../lib/time.ts'
import type { Column, FileMark, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import type { Actor, SessionUser } from '../../types.ts'
import { recordAudit, recordDownload } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { Score, ScoreCell } from '../magang/nilai.ts'
import { continuedAsSql, heldRow } from '../students/classes.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { termStarted, termStartedSql, terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { offeringNotFound } from './meetings.ts'
import { COMPONENTS, finalScoreSql, latestCourseNilai, score, scoreKey, weight } from './nilai-math.ts'
import type { Component } from './nilai-math.ts'
import { classOfferings, enrollments } from './schema.ts'
import { READ_ONLY_REASON, assertCanRead, assertTeaches, teaches } from './service.ts'
import { firstRow } from '../../lib/rows.ts'
import { studentNotFound } from '../students/service.ts'

// Nilai mata kuliah per kelas kuliah (spec 2026-11-29-nilai-mata-kuliah-design.md): five component scores on each class row

const perComponent = <T>(f: (c: Component) => T) => Object.fromEntries(COMPONENTS.map((c) => [c, f(c)])) as Record<Component, T>
const shape = <T extends z.ZodType>(t: T) => z.object({ kehadiran: t, tugas: t, sikap: t, praktik: t, ujian: t })
const LABEL = { kehadiran: 'Kehadiran', tugas: 'Tugas', sikap: 'Sikap', ujian: 'UAS', praktik: 'Praktik' } satisfies Record<Component, string>

const NilaiSheetRow = z.object({
  enrollmentId: z.string(),
  studentProfileId: z.string(),
  nim: z.string(),
  name: z.string(),
  // Left In house mid-term: still on the sheet, marked, and can be graded (D11)
  left: z.boolean(),
  // A left row a later program of the student now counts for, still sitting in the class: that program's level ("lanjut ke D2")
  continuedAs: z.enum(LEVELS).nullable(),
  // The entry or a later one in its chain is Lulus: a save that changes this row is refused NILAI_TERKUNCI
  locked: z.boolean(),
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

// Only the components sent change; null empties one. `before`, optional: the value each changed cell started from on the
// page; when the stored one differs, someone saved in between and it is refused (NILAI_BERUBAH; audit 2026-12-09). The Excel
// import and an older page send none.
export const NilaiSheetInput = z.object({
  rows: z.array(z.object({ enrollmentId: z.uuid(), scores: shape(Score.nullable().optional()).strict(), before: shape(Score.nullable().optional()).strict().optional() }).strict()).max(500)
    .refine((l) => new Set(l.map((r) => r.enrollmentId)).size === l.length, 'Mahasiswa tidak boleh diulang'),
}).strict().openapi('NilaiSheetInput')
export type NilaiSheetInput = { rows: { enrollmentId: string; scores: Partial<Record<Component, number | null>>; before?: Partial<Record<Component, number | null>> }[] }

const num = (v: string | null): number | null => (v === null ? null : Number(v))
const isStaff = (viewer: SessionUser) => viewer.roles.includes('staf_akademik')

/**
 * Days a dosen keeps writing nilai of a semester after Tutup semester, counted in WITA days, also once the next semester has
 * started: the nilai period runs into the next one (owner ruling R5, 2026-12-02). Staf Akademik have no limit.
 */
export const NILAI_GRACE_DAYS = 14

/** The earliest closed_at still in its days today: a semester closed at or after this instant (00:00 WITA, 14 days back) */
export function nilaiGraceFrom(now = new Date()): Date {
  return witaDayStart(new Date(Date.parse(`${witaDate(now)}T00:00:00Z`) - NILAI_GRACE_DAYS * 86_400_000).toISOString().slice(0, 10))
}

/**
 * A closed semester a dosen still writes nilai of: it ran (Mulai set started_at; one a later Mulai closed without ever
 * running gets none) and closed within NILAI_GRACE_DAYS
 */
const inNilaiGrace = (t: { startedAt: Date | null; closedAt: Date | null }, now = new Date()): boolean =>
  t.startedAt !== null && t.closedAt !== null && t.closedAt >= nilaiGraceFrom(now)

/** Why nilai can't be written now (D6, D13), in this order; null when it can */
function nilaiWriteRefusal(f: { termActive: boolean; closedAt: Date | null; startedAt: Date | null; cancelled: boolean }, staff: boolean): string | null {
  if (f.cancelled) return 'Kelas kuliah ini dibatalkan. Pulihkan dulu bila ingin mengisi nilainya.'
  // A term never started still loses rows when a student leaves (leaveClasses, syncActiveTerm, Lulus)
  if (!termStarted({ startedAt: f.startedAt, isActive: f.termActive, closedAt: f.closedAt })) return 'Semester ini belum dimulai, jadi nilainya belum bisa diisi.'
  if (f.closedAt && !staff && !inNilaiGrace(f)) return 'Semester ini sudah ditutup. Minta Staf Akademik bila ada nilai yang perlu diperbaiki.'
  // Started, then switched off without closing: only data from before Nonaktifkan semester was removed (2026-11-29), or a
  // rollback to v1.2.1, holds it. Its nilai stay, and only Staf Akademik corrects them
  if (!f.termActive && !f.closedAt && !staff) return 'Semester ini sedang tidak berjalan. Minta Staf Akademik bila ada nilai yang perlu diperbaiki.'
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
  const [o] = await tx.select({ cancelledAt: classOfferings.cancelledAt, termActive: terms.isActive, closedAt: terms.closedAt, startedAt: terms.startedAt, weights: perComponent(weight) })
    .from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).where(eq(classOfferings.id, offeringId))
  if (!o) throw offeringNotFound()
  const rows = await tx
    .select({ enrollmentId: enrollments.id, studentProfileId: enrollments.studentProfileId, nim: students.nim, name: users.name, leftReason: enrollments.leftReason, continuedAs: continuedAsSql, scores: perComponent(score), final: finalScoreSql })
    .from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .where(and(eq(enrollments.offeringId, offeringId), heldRow))
    .orderBy(asc(users.name), asc(students.nim))
  const locked = await lockedByLulus(tx, [...new Set(rows.map((r) => r.studentProfileId))])
  const reason = nilaiWriteRefusal({ termActive: o.termActive, closedAt: o.closedAt, startedAt: o.startedAt, cancelled: o.cancelledAt !== null }, isStaff(viewer))
  return {
    offeringId,
    weights: perComponent((c) => o.weights[c] ?? 0),
    editable: reason === null,
    readOnlyReason: reason,
    rows: rows.map((r) => ({
      enrollmentId: r.enrollmentId, studentProfileId: r.studentProfileId, nim: r.nim, name: r.name, left: r.leftReason === 'status', continuedAs: r.continuedAs, locked: locked.has(r.studentProfileId),
      scores: perComponent((c) => num(r.scores[c])), final: num(r.final),
    })),
  }
}

/** The nilai sheet of a kelas kuliah: Staf Akademik any, a dosen only one they teach (404 otherwise), Pimpinan any read-only */
export async function getNilaiSheet(offeringId: string, viewer: SessionUser): Promise<NilaiSheet> {
  await assertCanRead(db, offeringId, viewer)
  const sheet = await sheetOf(db, offeringId, viewer)
  return (await teaches(db, offeringId, viewer)) ? sheet : { ...sheet, editable: false, readOnlyReason: READ_ONLY_REASON }
}

/** Simpan nilai of a kelas kuliah. Takes the rounds lock first, as Luluskan does, so a Lulus never stands on a nilai changed beside it */
export async function saveNilaiSheet(offeringId: string, input: NilaiSheetInput, viewer: SessionUser, actor: Actor): Promise<NilaiSheet> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    // Tutup semester holds this exclusive: a save lands before the close or reads the closed term
    await classRowsShared(tx)
    return (await applyNilaiSheet(tx, offeringId, input, viewer, actor)).sheet
  })
}

/**
 * One Simpan nilai inside the caller's transaction, which already holds lockRounds and classRowsShared. Locks the class row, then its rows;
 * every refusal comes before any write. Returns the sheet and how many rows changed. A value equal to the stored one is no change: no write, no audit, no Lulus check.
 */
async function applyNilaiSheet(tx: DbOrTx, offeringId: string, input: NilaiSheetInput, viewer: SessionUser, actor: Actor): Promise<{ sheet: NilaiSheet; changed: number }> {
  const [o] = await tx.select({ termId: classOfferings.termId, cancelledAt: classOfferings.cancelledAt, weights: perComponent(weight) })
    .from(classOfferings).where(eq(classOfferings.id, offeringId)).for('update')
  if (!o) throw offeringNotFound()
  await assertTeaches(tx, offeringId, viewer)
  // Read, not locked: classRowsShared already keeps Tutup and Ubah tanggal semester out
  const t = firstRow(await tx.select({ isActive: terms.isActive, closedAt: terms.closedAt, startedAt: terms.startedAt }).from(terms).where(eq(terms.id, o.termId)))
  const refused = nilaiWriteRefusal({ termActive: t.isActive, closedAt: t.closedAt, startedAt: t.startedAt, cancelled: o.cancelledAt !== null }, isStaff(viewer))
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

  // A changed cell someone else saved since the page loaded: theirs stays, and the page reloads before saving again
  const stale = changes.flatMap((ch) => {
    const before = input.rows.find((r) => r.enrollmentId === ch.row.id)?.before
    return ch.keys.filter((c) => before && before[c] !== undefined && before[c] !== num(ch.row.scores[c])).map((c) => ({ ch, c }))
  })[0]
  if (stale) {
    const s = firstRow(await tx.select({ name: users.name }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(users, eq(users.id, students.userId)).where(eq(studentProfiles.id, stale.ch.row.studentProfileId)))
    const now = num(stale.ch.row.scores[stale.c])
    throw new AppError(409, 'NILAI_BERUBAH', `Nilai ${LABEL[stale.c].toLowerCase()} ${s.name} baru diubah orang lain (sekarang ${now ?? 'kosong'}). Periksa nilainya, lalu simpan lagi. Tidak ada yang disimpan.`, { enrollmentId: stale.ch.row.id })
  }

  const locked = await lockedByLulus(tx, [...new Set(changes.map((ch) => ch.row.studentProfileId))])
  const lulus = changes.find((ch) => locked.has(ch.row.studentProfileId))
  if (lulus) {
    const s = firstRow(await tx.select({ name: users.name }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(users, eq(users.id, students.userId)).where(eq(studentProfiles.id, lulus.row.studentProfileId)))
    throw new AppError(409, 'NILAI_TERKUNCI', `${s.name} sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.`, { enrollmentId: lulus.row.id })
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
  return { sheet: await sheetOf(tx, offeringId, viewer), changed: changes.length }
}

/** Template and import columns of a kelas kuliah: NIM, Nama (ignored on upload), then one per component with weight above 0 */
export function nilaiColumns(weights: Record<Component, number>): [Column, Column, ...Column[]] {
  return [
    { key: 'nim', header: 'NIM', example: '', text: true },
    { key: 'name', header: 'Nama', example: '', optional: true },
    ...COMPONENTS.filter((c) => weights[c] > 0).map((c) => ({ key: c, header: `${LABEL[c]} (${weights[c]}%)`, ...(c === 'ujian' && { formerHeader: `Ujian (${weights[c]}%)` }), example: '', note: '0 sampai 100. Kosong: tidak diubah.' })),
  ]
}

/** The columns an upload to this kelas kuliah must have; 404 for a dosen who doesn't teach it */
export async function nilaiImportColumns(offeringId: string, viewer: SessionUser): Promise<Column[]> {
  return nilaiColumns((await getNilaiSheet(offeringId, viewer)).weights)
}

/** The sheet as an Excel file, pre-filled with the current scores, so a dosen fills it in and uploads it back */
export async function nilaiTemplate(offeringId: string, viewer: SessionUser, actor: Actor): Promise<{ file: Uint8Array; filename: string }> {
  const sheet = await getNilaiSheet(offeringId, viewer)
  const k = firstRow(await db.select({ code: courses.code, kelas: cohorts.label }).from(classOfferings)
    .innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).where(eq(classOfferings.id, offeringId)))
  const rows = sheet.rows.map((r) => ({ nim: r.nim, name: r.name, ...Object.fromEntries(COMPONENTS.map((c) => [c, r.scores[c] ?? ''])) }))
  // NIMs, names and scores leave the app, as with the class export (audit 2026-12-09)
  const file = await writeSheet(nilaiColumns(sheet.weights), rows, nilaiMark(offeringId, `${k.code} ${k.kelas}`, sheet))
  await recordDownload({ actorId: actor.id, action: 'class_offering.nilai_template_downloaded', entityType: 'class_offering', entityId: offeringId, after: { count: rows.length }, ip: actor.ip })
  return { file, filename: `nilai-${k.code}-${k.kelas}.xlsx`.replace(/[^\w.-]+/g, '-') }
}

/** Refuses a nilai file downloaded from another kelas kuliah; one without a mark (a CSV, or made by hand) goes on (SAK-47) */
export const nilaiFileFor = (offeringId: string) => (mark: FileMark) => {
  if (mark.id !== offeringId) throw new AppError(422, 'WRONG_KELAS_KULIAH', `File ini untuk ${mark.name}, bukan kelas kuliah ini. Unduh template dari kelas kuliah ini.`)
}

/**
 * The mark of a file with a kelas kuliah's nilai columns (the template, the class's Unduh Excel): its kelas kuliah, so it
 * can't be uploaded into another one (SAK-47, SAK-98), and the nilai it was made with, so an upload can tell a cell
 * changed in the file from one changed since by someone else (SAK-93)
 */
export function nilaiMark(offeringId: string, name: string, sheet: NilaiSheet): FileMark {
  const nilai = Object.fromEntries(sheet.rows.map((r) => [r.nim.toUpperCase(), Object.fromEntries(COMPONENTS.filter((c) => sheet.weights[c] > 0).map((c) => [c, r.scores[c] ?? null]))]))
  return { id: offeringId, name, data: JSON.stringify({ nilai }) }
}

type Downloaded = Map<string, Partial<Record<Component, number | null>>>
const DownloadedMark = z.object({ nilai: z.record(z.string(), z.record(z.string(), z.number().nullable())) })
/**
 * The nilai a template was made with, by NIM, from its mark (SAK-93); null for a file without them (a CSV, one made by
 * hand, or a template downloaded before they were kept), whose cells all count as typed
 */
export function downloadedNilai(mark: FileMark | undefined): Downloaded | null {
  if (!mark?.data) return null
  let parsed: unknown
  try { parsed = JSON.parse(mark.data) } catch { return null }
  const r = DownloadedMark.safeParse(parsed)
  if (!r.success) return null
  return new Map(Object.entries(r.data.nilai).map(([nim, v]) => [nim.toUpperCase(), Object.fromEntries(COMPONENTS.filter((c) => c in v).map((c) => [c, v[c]]))]))
}

/**
 * Impor nilai of one kelas kuliah: every row checked, then all go in as one Simpan nilai (one audit row) or none. An empty
 * cell leaves the score, a row of empty cells is skipped; a dry run does everything and rolls back. With the nilai the
 * template was made with (`downloaded`), a cell still holding its downloaded value is left as it is, and a changed one is
 * saved only if nobody changed that nilai since the download (NILAI_BERUBAH, naming the row), as on the sheet (SAK-93).
 */
export async function importNilaiSheet(offeringId: string, rows: SheetRow[], viewer: SessionUser, actor: Actor, dryRun = false, downloaded: Downloaded | null = null): Promise<ImportOutcome> {
  const sheet = await getNilaiSheet(offeringId, viewer)
  const columns = nilaiColumns(sheet.weights)
  const weighted = COMPONENTS.filter((c) => sheet.weights[c] > 0)
  const schema = z.object({ nim: z.string().trim().min(1), name: z.string().optional(), ...Object.fromEntries(weighted.map((c) => [c, ScoreCell])) })
  const { valid, errors } = parseRows(rows, columns, schema)
  const header = (key: string) => columns.find((c) => c.key === key)!.header
  const byNim = new Map(sheet.rows.map((r) => [r.nim.toUpperCase(), r]))
  const extra: ImportError[] = []
  const seen = new Set<string>()
  const planned: { row: number; enrollmentId: string; scores: Partial<Record<Component, number>>; before?: Partial<Record<Component, number | null>> }[] = []
  for (const { row, data } of valid) {
    const nim = data.nim.toUpperCase()
    const got = data as Record<string, unknown>
    const was = downloaded?.get(nim)
    // A cell still as downloaded wasn't typed: it leaves the nilai as it is now
    const scores = Object.fromEntries(weighted.filter((c) => got[c] !== undefined && !(was && c in was && was[c] === got[c])).map((c) => [c, got[c]])) as Partial<Record<Component, number>>
    if (seen.has(nim)) extra.push({ row, column: header('nim'), message: `NIM ${data.nim} muncul lebih dari sekali` })
    seen.add(nim)
    const on = byNim.get(nim)
    if (!on) extra.push({ row, column: header('nim'), message: `NIM ${data.nim} tidak ada di kelas kuliah ini` })
    // Empty cells mean unchanged, so a row with no scores is skipped (a pre-filled template of a partly graded class)
    else if (Object.keys(scores).length) planned.push({ row, enrollmentId: on.enrollmentId, scores, ...(was && { before: Object.fromEntries(Object.keys(scores).filter((c) => c in was).map((c) => [c, was[c as Component]])) }) })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], columns)

  const rollback = new Error('dry run')
  let changed = 0
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      await classRowsShared(tx)
      try {
        changed = (await applyNilaiSheet(tx, offeringId, { rows: planned.map((p) => ({ enrollmentId: p.enrollmentId, scores: p.scores, before: p.before })) }, viewer, actor)).changed
      } catch (err) {
        // A Lulus student or a nilai changed since the download names the row; the other refusals concern the whole file
        const id = err instanceof AppError && (err.code === 'NILAI_TERKUNCI' || err.code === 'NILAI_BERUBAH') ? (err.details as { enrollmentId: string }).enrollmentId : undefined
        const at = planned.find((p) => p.enrollmentId === id)
        // The same file would be refused again: an import is put right with a fresh template, not a second save
        const text = (err as AppError).code === 'NILAI_BERUBAH' ? (err as AppError).message.replace('Periksa nilainya, lalu simpan lagi.', 'Unduh template lagi, isi ulang, lalu unggah.') : (err as AppError).message
        if (at) throw importFailed([{ row: at.row, message: text }], columns)
        throw err
      }
      if (dryRun) throw rollback
    })
  } catch (err) {
    if (err !== rollback) throw err
  }
  return { imported: changed }
}

export const ClosePreview = z.object({
  incomplete: z.array(z.object({ offeringId: z.string(), course: z.string(), kelas: z.string(), missing: z.number().int() })),
}).openapi('ClosePreview')
export type ClosePreview = z.infer<typeof ClosePreview>

/** Classes of the term, not cancelled, with sheet rows still lacking a final nilai: what Tutup semester warns about */
export async function closePreview(termId: string): Promise<ClosePreview> {
  const [t] = await db.select({ id: terms.id }).from(terms).where(eq(terms.id, termId))
  if (!t) throw new AppError(404, 'TERM_NOT_FOUND', 'Semester tidak ditemukan')
  const missing = sql<number>`count(*) filter (where ${finalScoreSql} is null)`.mapWith(Number)
  const rows = await db
    .select({ offeringId: classOfferings.id, course: courses.name, kelas: cohorts.label, missing })
    .from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .where(and(eq(classOfferings.termId, termId), isNull(classOfferings.cancelledAt), heldRow))
    .groupBy(classOfferings.id, courses.code, courses.name, cohorts.label)
    .having(gt(missing, 0))
    .orderBy(asc(cohorts.label), asc(courses.code), asc(classOfferings.id))
  return { incomplete: rows }
}

export const StudentCourseNilai = z.object({
  terms: z.array(z.object({
    termId: z.string(),
    name: z.string(),
    // The semester of the student's own kelas's classes that term (the most common, the higher on a tie), else the highest:
    // a retake in a younger kelas doesn't name it
    semester: z.number().int(),
    courses: z.array(z.object({
      enrollmentId: z.string(), code: z.string(), name: z.string(), sks: z.number().int(),
      // The program entry the row is of (the card covers every program of the person)
      level: z.enum(LEVELS),
      final: z.number().nullable(),
      // The attempt Luluskan reads (courseGaps): not replaced by a later attempt of the course, and its semester has started
      counts: z.boolean(),
      // When the nilai was last saved (any component); null for one never saved through the app
      scoredAt: IsoInstant.nullable(),
    })),
  })),
}).openapi('StudentCourseNilai')
export type StudentCourseNilai = z.infer<typeof StudentCourseNilai>

/** A student's nilai per started semester, over every program entry of the person (earlier and later), oldest semester first */
export async function studentCourseNilai(profileId: string): Promise<StudentCourseNilai> {
  const [p] = await db.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, profileId))
  if (!p) throw studentNotFound()
  // The row Luluskan reads for the person's latest program entry (latestCourseNilai, whose chain holds every earlier one)
  const latest = sql`select sp.id from ${studentProfiles} sp where sp.student_id = ${p.studentId} and not exists (select 1 from ${studentProfiles} n where n.previous_profile_id = sp.id)`
  const read = sql`select enrollment_id from (${latestCourseNilai(latest)}) l`
  const rows = await db
    .select({
      enrollmentId: enrollments.id, term: terms, semester: classOfferings.semester, ownKelas: sql<boolean>`${enrollments.source} <> 'manual'`.mapWith(Boolean), level: studentProfiles.level, code: courses.code, name: courses.name,
      sks: sql<number>`coalesce(${classOfferings.sks}, ${courses.sks})`.mapWith(Number), final: finalScoreSql,
      counts: sql<boolean>`${enrollments.id} in (${read})`, scoredAt: enrollments.scoredAt,
    })
    .from(enrollments)
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    // A semester that hasn't started takes no nilai and counts for nothing, so it isn't listed
    .where(and(eq(studentProfiles.studentId, p.studentId), heldRow, termStartedSql))
    .orderBy(asc(sql`${terms.academicYear} * 2 + (${terms.kind} = 'genap')::int`), asc(courses.code), asc(enrollments.createdAt), asc(enrollments.id))
  const out: StudentCourseNilai['terms'] = []
  for (const r of rows) {
    let t = out.find((x) => x.termId === r.term.id)
    if (!t) out.push(t = { termId: r.term.id, name: termView(r.term).name, semester: r.semester, courses: [] })
    t.courses.push({ enrollmentId: r.enrollmentId, code: r.code, name: r.name, sks: r.sks, level: r.level, final: num(r.final), counts: r.counts, scoredAt: r.scoredAt?.toISOString() ?? null })
  }
  // A row not added by hand is a class of the student's own kelas (source, ARCHITECTURE.md); a retake (manual) names the semester only when there is nothing else
  for (const t of out) {
    const of = rows.filter((r) => r.term.id === t.termId)
    const own = of.filter((r) => r.ownKelas).map((r) => r.semester)
    const n = (x: number) => own.filter((y) => y === x).length
    t.semester = own.length ? own.reduce((best, x) => (n(x) > n(best) || (n(x) === n(best) && x > best) ? x : best)) : Math.max(...of.map((r) => r.semester))
  }
  return { terms: out }
}
