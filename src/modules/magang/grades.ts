import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { hasTugasAkhir } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { currentPeriod } from '../students/periods.ts'
import { studentProfiles } from '../students/schema.ts'
import { assertLecturer, mapPgError, studentNotFound } from '../students/service.ts'
import {
  ASPECTS, ASPECT_LABELS, EXAMS, EXAM_WEIGHTS, ExamNilai, FROZEN_WEIGHTS, GRADER_ROLES, Grader, PEMBIMBING_ASPECTS, RoleWeights, StudentNilai,
  aspectScoreKey, aspectWeightKey, aspectsOf, examAverageSql, examDoneSql, graderResultSql,
} from './exam-sql.ts'
import type { Aspect, Exam, GraderRole } from './exam-sql.ts'
import { Score, countedMagang } from './nilai.ts'
import { examGrades, latestMagang, magang, tugasAkhir } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

// The exams, their average and the nilai schemas: exam-sql.ts, which state.ts, invariants.ts and the student schema read
// without this module's imports
export { GRADER_ROLES, Grader, StudentNilai, examAverageSql, examDoneSql }
export type { Aspect, Exam, GraderRole } from './exam-sql.ts'
type ExamTarget = { exam: 'ujian_laporan'; magangId: string } | { exam: 'tugas_akhir'; tugasAkhirId: string }

const num = (v: string | null) => (v === null ? null : Number(v))
const col = (a: Aspect) => sql.raw(`score_${a}`)
// One grader's scores: their role's aspects only
type PartValues = Partial<Record<Aspect, number | null>>
const partsOf = (role: GraderRole, r: typeof examGrades.$inferSelect | undefined): PartValues =>
  Object.fromEntries(aspectsOf(role).map((a) => [a, num(r?.[aspectScoreKey(a)] ?? null)]))
export async function examNilaiOf(tx: DbOrTx, target: ExamTarget): Promise<ExamNilai> {
  const id = target.exam === 'ujian_laporan' ? target.magangId : target.tugasAkhirId
  return firstRow([...(await examNilaisOf(tx, target.exam, [id])).values()])
}

/**
 * examNilaiOf for many magang (or tugas akhir) ids of one exam, by id, in a few queries however many there are, so a
 * list (the dosen's Nilai page) reads them together instead of four queries a row. An id with no row gets what
 * examNilaiOf gives it: EXAM_WEIGHTS, three empty graders, no average.
 */
export async function examNilaisOf(tx: DbOrTx, exam: Exam, ids: string[]): Promise<Map<string, ExamNilai>> {
  const out = new Map<string, ExamNilai>()
  if (!ids.length) return out
  const isUjian = exam === 'ujian_laporan'
  const parent = isUjian ? magang : tugasAkhir
  const frozen = await tx.select({ id: parent.id, ...Object.fromEntries(ASPECTS.map((a) => [a, parent[aspectWeightKey(a)]])) as Record<Aspect, typeof magang.weightFormat> })
    .from(parent).where(inArray(parent.id, ids))
  const targets = ids.map((id) => {
    const p = frozen.find((r) => r.id === id)
    // The columns are all null or all set
    const w: Record<Aspect, number> = p && p.format !== null ? p as Record<Aspect, number> : { ...EXAM_WEIGHTS.pembimbing, ...EXAM_WEIGHTS.penguji }
    return { id, w }
  })
  const fk = isUjian ? examGrades.magangId : examGrades.tugasAkhirId
  // A grader's result weighs by their exam's weights, written into the query as before: one query per set of weights
  // (all exams share EXAM_WEIGHTS until a change, so this is one query)
  const byWeights = new Map<string, { w: Record<Aspect, number>; ids: string[] }>()
  for (const t of targets) {
    const key = JSON.stringify(ASPECTS.map((a) => t.w[a]))
    byWeights.set(key, { w: t.w, ids: [...(byWeights.get(key)?.ids ?? []), t.id] })
  }
  const rows = (await Promise.all([...byWeights.values()].map(({ w, ids: group }) =>
    tx.select({
      target: fk, role: examGrades.role, dosenId: examGrades.dosenId, dosenName: users.name,
      ...Object.fromEntries(ASPECTS.map((a) => [a, examGrades[aspectScoreKey(a)]])) as Record<Aspect, typeof examGrades.scoreFormat>,
      result: graderResultSql(examGrades.role, (a) => sql`${examGrades}.${col(a)}`, (a) => sql`${w[a]}`),
    }).from(examGrades).leftJoin(users, eq(users.id, examGrades.dosenId)).where(inArray(fk, group))))).flat()
  const supervisors = isUjian
    ? await tx.select({ magangId: magang.id, id: users.id, name: users.name }).from(magang).innerJoin(users, eq(users.id, magang.supervisorId)).where(inArray(magang.id, ids))
    : []
  const values = sql.join(ids.map((id) => sql`(${id}::uuid)`), sql`, `)
  const agg = await tx.execute<{ id: string; average: string | null; done: number }>(sql`select t.id, ${examAverageSql(exam, sql`t.id`)} as average, ${examDoneSql(exam, sql`t.id`)} as done
    from (values ${values}) as t(id)`)
  for (const { id, w } of targets) {
    const weights = { pembimbing: pickAspects(w, 'pembimbing'), penguji: pickAspects(w, 'penguji_1') } as ExamNilai['weights']
    const s = supervisors.find((x) => x.magangId === id)
    const supervisor = s ? { id: s.id, name: s.name } : null
    const graders = GRADER_ROLES.map((role): Grader => {
      const r = rows.find((x) => x.target === id && x.role === role)
      return {
        role,
        dosen: role === 'pembimbing' && isUjian ? supervisor : r?.dosenId ? { id: r.dosenId, name: r.dosenName! } : null,
        scores: Object.fromEntries(aspectsOf(role).map((a) => [a, num(r?.[a] ?? null)])),
        result: num(r?.result ?? null),
      }
    })
    const a = firstRow([...agg].filter((x) => x.id === id))
    out.set(id, { weights, graders, average: num(a.average), done: a.done })
  }
  return out
}

/**
 * Why this entry's nilai ujian laporan magang can't change, or null (NILAI_TERKUNCI): the entry is Lulus or Naik program,
 * or its counted magang was carried from an earlier entry that is Lulus, which graduated on these nilai. `lock` holds that
 * earlier entry while a save goes on.
 */
async function ujianLaporanLock(tx: DbOrTx, profileId: string, m: { studentProfileId: string } | undefined | null, lock = false): Promise<string | null> {
  const { status } = await currentPeriod(tx, profileId)
  if (status === 'lulus') return 'Sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.'
  if (status === 'naik_program') return 'Sudah Naik program. Isi nilai di data programnya yang baru.'
  if (m && m.studentProfileId !== profileId) {
    const q = tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, m.studentProfileId))
    const owner = firstRow(lock ? await q.for('no key update') : await q)
    if ((await currentPeriod(tx, m.studentProfileId)).status === 'lulus') return `Nilai ujian laporan magang ini milik program ${owner.level.toUpperCase()} yang sudah Lulus, jadi tidak diubah lagi.`
  }
  return null
}

export async function studentNilaiOf(tx: DbOrTx, profileId: string): Promise<StudentNilai> {
  const m = await countedMagang(tx, profileId)
  const [ta] = await tx.select({ id: tugasAkhir.id }).from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, profileId))
  return {
    ujianLaporan: m ? await examNilaiOf(tx, { exam: 'ujian_laporan', magangId: m.id }) : null,
    ujianLaporanLocked: await ujianLaporanLock(tx, profileId, m),
    tugasAkhir: ta ? await examNilaiOf(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id }) : null,
  }
}

/**
 * The two exams' nilai alone, for the transkrip: the ujian laporan on the entry's counted magang (latest_magang), the
 * tugas akhir on its own row; null with no such magang or row, or no average yet (examAverageSql). One query.
 */
export async function examAveragesOf(tx: DbOrTx, profileId: string): Promise<{ ujianLaporan: number | null; tugasAkhir: number | null }> {
  const r = firstRow(await tx.execute<{ ujian_laporan: string | null; tugas_akhir: string | null }>(sql`select
    ${examAverageSql('ujian_laporan', sql`(select ${latestMagang.magangId} from ${latestMagang} where ${latestMagang.studentProfileId} = ${profileId})`)} as ujian_laporan,
    ${examAverageSql('tugas_akhir', sql`(select ${tugasAkhir.id} from ${tugasAkhir} where ${tugasAkhir.studentProfileId} = ${profileId})`)} as tugas_akhir`))
  return { ujianLaporan: num(r.ujian_laporan), tugasAkhir: num(r.tugas_akhir) }
}

/** A student's nilai of both exams, every grader's aspects, for their page (GET /api/students/{id}/nilai); an unknown entry is not found */
export async function getStudentNilai(profileId: string): Promise<StudentNilai> {
  if (!(await db.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, profileId))).length) throw studentNotFound()
  return studentNilaiOf(db, profileId)
}

// Any of the eight aspects; applyGrade refuses one of the other role's (ASPEK_SALAH)
const PartsIn = z.object(Object.fromEntries(ASPECTS.map((a) => [a, Score.nullable().optional()])) as Record<Aspect, z.ZodOptional<z.ZodNullable<typeof Score>>>).strict()

// Staf Akademik: one grader of one exam. `dosenId` picks (or with null removes) the grader; the ujian laporan pembimbing is
// the magang's own dosen pembimbing, so it takes none. `scores`: only the aspects sent change, null empties one; only the
// role's own aspects may be sent. `before`: each sent aspect as the form loaded it; one stored differently now was saved
// by someone else meanwhile, and the save is refused (NILAI_BERUBAH). Without it a save replaces what is there.
export const GradeBody = z.object({
  studentProfileId: z.uuid(),
  exam: z.enum(EXAMS),
  role: z.enum(GRADER_ROLES),
  dosenId: z.uuid().nullable().optional(),
  scores: PartsIn.optional(),
  before: PartsIn.optional(),
}).strict().refine((b) => !(b.exam === 'ujian_laporan' && b.role === 'pembimbing' && b.dosenId !== undefined), {
  path: ['dosenId'], message: 'Pembimbing ujian laporan magang adalah dosen pembimbing magangnya. Ganti lewat Ganti dosen pembimbing.',
}).openapi('GradeBody')
export type GradeBody = z.infer<typeof GradeBody>

// A dosen: their own aspects of one exam; who they are on it is worked out from who they are
export const DosenGradeBody = z.object({ studentProfileId: z.uuid(), exam: z.enum(EXAMS), scores: PartsIn, before: PartsIn.optional() }).strict().openapi('DosenGradeBody')
export type DosenGradeBody = z.infer<typeof DosenGradeBody>

// What a dosen gets back: their own row, their role's weights and the exam's average, nothing of the other graders
export const DosenExamNilai = z.object({
  role: z.enum(GRADER_ROLES),
  weights: RoleWeights,
  scores: Grader.shape.scores,
  result: z.number().nullable(),
  average: z.number().nullable(),
  done: z.number(),
}).openapi('DosenExamNilai')
export type DosenExamNilai = z.infer<typeof DosenExamNilai>

const conflict = (code: string, message: string) => new AppError(409, code, message)
const ROLE_LABELS: Record<GraderRole, string> = { pembimbing: 'Pembimbing', penguji_1: 'Penguji 1', penguji_2: 'Penguji 2' }
const EXAM_NAMES: Record<Exam, string> = { ujian_laporan: 'ujian laporan magang', tugas_akhir: 'tugas akhir' }
const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]))
// A role's aspects, out of all eight
const pickAspects = <T>(o: Record<Aspect, T>, role: GraderRole): Partial<Record<Aspect, T>> => Object.fromEntries(aspectsOf(role).map((a) => [a, o[a]]))

// What a save asks of its exam: the entry, the dosen it picks (if any), and whether it fills an aspect
type ExamSave = { id: string; level: Level; dosenId: string | null | undefined; writesParts: boolean }

/**
 * The magang whose ujian laporan a save is for: the entry's counted one (countedMagang), which must have ended Kembali; its
 * aspects need the laporan. Locked once the entry is Lulus or Naik program, or a carried magang's own entry is Lulus;
 * Urungkan lulus opens it again.
 */
async function ujianLaporanFor(tx: DbOrTx, s: ExamSave) {
  const m = await countedMagang(tx, s.id)
  const locked = await ujianLaporanLock(tx, s.id, m, true)
  if (locked) throw conflict('NILAI_TERKUNCI', locked)
  if (!m || m.endedAs !== 'kembali') {
    throw conflict('MAGANG_BELUM_KEMBALI', m && !m.endedAs
      ? 'Masih magang. Catat Kembali dari tempat magang dulu, lalu isi nilainya.'
      : 'Belum ada magang yang selesai (Kembali dari tempat magang), jadi belum ada nilai untuk diisi.')
  }
  if (s.dosenId) await assertLecturer(tx, s.dosenId)
  if (s.writesParts && !m.laporanDriveId) throw conflict('LAPORAN_BELUM_ADA', 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu, lalu isi nilai ujian laporan magang.')
  return m
}

/** The D3 entry's tugas akhir a save is for, undefined while it has no row; its aspects need the document. Locked once the entry is Lulus or Naik program. */
async function tugasAkhirFor(tx: DbOrTx, s: ExamSave) {
  if (!hasTugasAkhir(s.level)) throw conflict('TUGAS_AKHIR_TIDAK_ADA', `Program ${s.level.toUpperCase()} tidak punya tugas akhir.`)
  const { status } = await currentPeriod(tx, s.id)
  if (status === 'lulus') throw conflict('NILAI_TERKUNCI', 'Sudah Lulus, jadi nilai tugas akhir dan dosen penilainya tidak diubah lagi. Urungkan lulus dulu bila salah.')
  if (status === 'naik_program') throw conflict('NILAI_TERKUNCI', 'Sudah Naik program. Isi nilai di data programnya yang baru.')
  if (s.dosenId) await assertLecturer(tx, s.dosenId)
  const [ta] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, s.id))
  if (s.writesParts && !ta?.driveId) throw conflict('TUGAS_AKHIR_BELUM_ADA', 'Tugas akhirnya belum diunggah. Unggah tugas akhir dulu, lalu isi nilainya.')
  return ta
}

/**
 * Simpan nilai of one grader of one exam inside the caller's transaction, which holds the rounds lock; every refusal comes
 * before a write. Whether the exam takes nilai at all: ujianLaporanFor, tugasAkhirFor. A grader fills only their role's
 * aspects (ASPEK_SALAH). Aspects need the grader's dosen, and the three graders of one exam are different people (the
 * ujian laporan pembimbing is the magang's dosen pembimbing). A new dosen clears the aspects the last one entered;
 * keepFilled (the import, SAK-97) refuses that unless the input fills every aspect of the role, where Isi nilai warns and
 * goes on. It doesn't read the nilai back: the import saves many rows while every other save waits, and needs no answer
 * per row.
 */
export async function applyGrade(tx: DbOrTx, input: GradeBody, actor: Actor, opts: { keepFilled?: boolean } = {}): Promise<void> {
  const { studentProfileId: id, exam, role } = input
  const [entry] = await tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
  if (!entry) throw studentNotFound()
  const own = aspectsOf(role)
  // Sent at all, null too: the other role's columns stay null by the table's check (exam_grades_role_aspects)
  const wrong = ASPECTS.find((a) => input.scores?.[a] !== undefined && !own.includes(a))
  if (wrong) {
    const owner = (PEMBIMBING_ASPECTS as readonly Aspect[]).includes(wrong) ? 'Pembimbing' : 'Penguji'
    throw new AppError(422, 'ASPEK_SALAH', `${ASPECT_LABELS[wrong]} diisi oleh ${owner}, bukan ${ROLE_LABELS[role]}.`)
  }
  const isUjian = exam === 'ujian_laporan'
  const forExam: ExamSave = { id, level: entry.level, dosenId: input.dosenId, writesParts: own.some((a) => input.scores?.[a] != null) }
  const m = isUjian ? await ujianLaporanFor(tx, forExam) : undefined
  const ta = isUjian ? undefined : await tugasAkhirFor(tx, forExam)
  let target: ExamTarget | undefined = m ? { exam: 'ujian_laporan', magangId: m.id } : ta && { exam: 'tugas_akhir', tugasAkhirId: ta.id }

  const rows = target ? await tx.select().from(examGrades).where(targetWhere(target)) : []
  const row = rows.find((r) => r.role === role)
  // The ujian laporan pembimbing is the magang's dosen pembimbing, never stored on the row
  const ownDosen = !(isUjian && role === 'pembimbing')
  const before = { dosenId: row?.dosenId ?? null, ...partsOf(role, row) }
  const dosenId = !ownDosen || input.dosenId === undefined ? before.dosenId : input.dosenId
  // A new dosen fills the aspects themselves: the last one's go with them
  const kept = dosenId !== before.dosenId && dosenId !== null ? partsOf(role, undefined) : partsOf(role, row)
  const parts: PartValues = { ...kept, ...Object.fromEntries(own.filter((a) => input.scores?.[a] !== undefined).map((a) => [a, input.scores![a]])) }
  const emptied = dosenId !== before.dosenId && before.dosenId ? own.filter((a) => before[a] !== null && parts[a] === null) : []
  if (opts.keepFilled && emptied.length) {
    const last = firstRow(await tx.select({ name: users.name }).from(users).where(eq(users.id, before.dosenId!)))
    throw conflict('NILAI_DIKOSONGKAN', `${ROLE_LABELS[role]} ${EXAM_NAMES[exam]} sekarang ${last.name} dan nilainya sudah diisi. Dosen baru mengisi nilainya sendiri, jadi nilai ${last.name} dikosongkan: ${emptied.map((a) => ASPECT_LABELS[a]).join(', ')}. Isi semua nilai ${ROLE_LABELS[role]} di baris ini, atau ganti dosennya lewat Isi nilai.`)
  }
  const hasParts = own.some((a) => parts[a] !== null)
  if (hasParts && ownDosen && !dosenId) {
    if (before.dosenId) throw conflict('NILAI_ADA', `${ROLE_LABELS[role]} sudah mengisi nilai. Kosongkan nilainya dulu, lalu hapus dosennya.`)
    throw conflict('PENGUJI_BELUM_ADA', `Pilih dosen ${ROLE_LABELS[role]} dulu, lalu isi nilainya.`)
  }
  if (dosenId && dosenId !== before.dosenId) {
    const other = rows.find((r) => r.role !== role && r.dosenId === dosenId)?.role ?? (dosenId === m?.supervisorId ? 'pembimbing' : null)
    if (other) throw conflict('DOSEN_SAMA', `Dosen ini sudah menjadi ${ROLE_LABELS[other]} ${EXAM_NAMES[exam]}. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.`)
  }

  const after = { dosenId, ...parts }
  const changed = own.filter((a) => parts[a] !== before[a])
  const stale = changed.find((a) => input.before?.[a] !== undefined && input.before[a] !== before[a])
  if (stale) throw conflict('NILAI_BERUBAH', `Nilai ${ASPECT_LABELS[stale]} ${ROLE_LABELS[role]} baru diubah orang lain (sekarang ${before[stale] ?? 'kosong'}). Periksa nilainya, lalu simpan lagi. Tidak ada yang disimpan.`)
  const keys = [...(dosenId !== before.dosenId ? ['dosenId'] : []), ...changed]
  if (!keys.length) return
  const now = new Date()
  // A grader picked before the document is in needs the tugas akhir row; the entry lock keeps it from coming or going
  target ??= { exam: 'tugas_akhir', tugasAkhirId: firstRow(await tx.insert(tugasAkhir).values({ studentProfileId: id }).returning({ id: tugasAkhir.id })).id }
  if (changed.some((a) => parts[a] !== null)) {
    // The exam's weights, all eight, frozen at its first saved aspect
    const table = isUjian ? magang : tugasAkhir
    await tx.update(table).set(FROZEN_WEIGHTS).where(and(eq(table.id, target.exam === 'ujian_laporan' ? target.magangId : target.tugasAkhirId), isNull(table.weightFormat)))
  }
  const values = {
    dosenId, ...Object.fromEntries(own.map((a) => [aspectScoreKey(a), parts[a]?.toString() ?? null])),
    // Who last changed an aspect and when: kept while aspects stay, cleared with them
    ...(changed.length && { scoredById: hasParts ? actor.id : null, scoredAt: hasParts ? now : null }),
  }
  if (!hasParts && !dosenId) {
    // Nothing left of the grader; a tugas akhir row with no document and no grader left goes too, as it held only them
    if (row) await tx.delete(examGrades).where(eq(examGrades.id, row.id))
    if (ta && !ta.driveId && rows.length <= 1) await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, ta.id))
  } else if (row) await tx.update(examGrades).set({ ...values, updatedAt: now }).where(eq(examGrades.id, row.id))
  else await tx.insert(examGrades).values({ role, ...target, ...values })
  await recordAudit({
    actorId: actor.id, action: isUjian ? 'magang.nilai_saved' : 'tugas_akhir.nilai_saved', entityType: 'student', entityId: id,
    before: { exam, role, ...pick(before, keys) }, after: { role, ...target, ...pick(after, keys) }, ip: actor.ip,
  }, tx)
}

const targetWhere = (target: ExamTarget) => target.exam === 'ujian_laporan' ? eq(examGrades.magangId, target.magangId) : eq(examGrades.tugasAkhirId, target.tugasAkhirId)
const anyPart = sql`coalesce(${sql.join(ASPECTS.map((a) => sql`${examGrades}.${col(a)}`), sql`, `)}) is not null`

/** Whether any grader of the exam has an aspect filled: an Urungkan that would lose it is refused (NILAI_ADA) */
export async function hasGradeParts(tx: DbOrTx, target: ExamTarget): Promise<boolean> {
  return (await tx.select({ id: examGrades.id }).from(examGrades).where(and(targetWhere(target), anyPart)).limit(1)).length > 0
}

/** The exam's graders that hold only a dosen, before its magang or tugas akhir row is deleted (exam_grades restricts that) */
export async function deleteEmptyGraders(tx: DbOrTx, target: ExamTarget): Promise<void> {
  await tx.delete(examGrades).where(and(targetWhere(target), sql`not (${anyPart})`))
}

/**
 * The magang's dosen pembimbing changes: the ujian laporan pembimbing row is theirs, so it goes (the new dosen fills it), in
 * the caller's transaction. Refused while it holds a nilai (NILAI_ADA), as the undos are: staff empty it first.
 */
export async function clearPembimbingGrade(tx: DbOrTx, magangId: string): Promise<void> {
  const [row] = await tx.delete(examGrades).where(and(eq(examGrades.magangId, magangId), eq(examGrades.role, 'pembimbing'))).returning()
  const parts = partsOf('pembimbing', row)
  if (PEMBIMBING_ASPECTS.some((a) => parts[a] !== null)) throw conflict('NILAI_ADA', `${ROLE_LABELS.pembimbing} sudah mengisi nilai. Kosongkan nilainya dulu, lalu ganti dosen pembimbingnya.`)
}

/**
 * The refusal for making `dosenId` the magang's dosen pembimbing while they are a penguji of its ujian laporan (DOSEN_SAMA),
 * as applyGrade words it; null when they are not
 */
// The step that frees the dosen, by where the magang stands (SAK-84): Isi nilai changes the penguji once the magang is back;
// while it runs, Isi nilai waits for Kembali (MAGANG_BELUM_KEMBALI)
const CLASH_NEXT = {
  kembali: 'Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.',
  berjalan: 'Pilih dosen lain. Pengujinya bisa diganti lewat Isi nilai setelah Kembali dari tempat magang dicatat.',
} as const
export async function pembimbingClash(tx: DbOrTx, magangId: string, dosenId: string, stands: keyof typeof CLASH_NEXT = 'kembali'): Promise<string | null> {
  const [r] = await tx.select({ role: examGrades.role }).from(examGrades).where(and(eq(examGrades.magangId, magangId), eq(examGrades.dosenId, dosenId)))
  return r ? `Dosen ini sudah menjadi ${ROLE_LABELS[r.role]} ${EXAM_NAMES.ujian_laporan}. Ketiga dosen penilainya harus orang yang berbeda. ${CLASH_NEXT[stands]}` : null
}

/** Simpan nilai (Staf Akademik): the rounds lock, then the entry, the order Luluskan and every wisuda write take */
export async function saveGrade(input: GradeBody, actor: Actor): Promise<StudentNilai> {
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      await applyGrade(tx, input, actor)
      return studentNilaiOf(tx, input.studentProfileId)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

// Who the dosen is on the entry's exam: the ujian laporan pembimbing is the counted magang's dosen pembimbing, every other
// grader their own row; null when they grade nothing there
async function roleOf(tx: DbOrTx, profileId: string, exam: Exam, dosenId: string): Promise<GraderRole | null> {
  if (exam === 'ujian_laporan') {
    const m = await countedMagang(tx, profileId)
    if (!m) return null
    if (m.supervisorId === dosenId) return 'pembimbing'
    const [r] = await tx.select({ role: examGrades.role }).from(examGrades).where(and(eq(examGrades.magangId, m.id), eq(examGrades.dosenId, dosenId)))
    return r?.role ?? null
  }
  const [r] = await tx.select({ role: examGrades.role }).from(examGrades).innerJoin(tugasAkhir, eq(tugasAkhir.id, examGrades.tugasAkhirId))
    .where(and(eq(tugasAkhir.studentProfileId, profileId), eq(examGrades.dosenId, dosenId)))
  return r?.role ?? null
}

/**
 * A dosen's own aspects from the dosen Nilai page: their row on that exam, found from who they are; a student or exam they
 * don't grade is not found, so a dosen learns nothing about other students. Answers their row and the exam's average only.
 */
export async function saveDosenGrade(input: DosenGradeBody, actor: Actor, dosenId: string): Promise<DosenExamNilai> {
  const { studentProfileId: id, exam, scores, before } = input
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      // The entry first, so the pembimbing can't change between finding the role and saving
      const [entry] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
      const role = entry && await roleOf(tx, id, exam, dosenId)
      if (!role) throw studentNotFound()
      await applyGrade(tx, { studentProfileId: id, exam, role, scores, before }, actor)
      const nilai = await studentNilaiOf(tx, id)
      const e = (exam === 'ujian_laporan' ? nilai.ujianLaporan : nilai.tugasAkhir)!
      const own = e.graders.find((g) => g.role === role)!
      return { role, weights: role === 'pembimbing' ? e.weights.pembimbing : e.weights.penguji, scores: own.scores, result: own.result, average: e.average, done: e.done }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
