import { eq, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { hasDosenRole, mapPgError } from '../students/service.ts'
import { ASPECTS, ASPECT_LABELS, EXAM_WEIGHTS, PEMBIMBING_ASPECTS, aspectsOf } from './exam-sql.ts'
import { applyGrade } from './grades.ts'
import type { Aspect, Exam, GradeBody, GraderRole } from './grades.ts'
import { ScoreCell, countedMagang } from './nilai.ts'

// The Excel import of nilai (Staf Akademik, spec 2026-12-05-nilai-tiga-dosen): one row per program entry, exam and grader.
// The entry is found by NIM and Program (one person may hold several programs under one NIM). An empty cell leaves that
// value as it is, so a file may carry only some parts, or only the dosen.
const EXAM_CELLS: Record<string, Exam> = { 'Ujian laporan magang': 'ujian_laporan', 'Tugas akhir': 'tugas_akhir' }
const ROLE_CELLS: Record<string, GraderRole> = { Pembimbing: 'pembimbing', 'Penguji 1': 'penguji_1', 'Penguji 2': 'penguji_2' }
export const NILAI_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '1001.26.09.2026', text: true },
  { key: 'level', header: 'Program', example: 'D1', options: LEVELS.map((l) => l.toUpperCase()) },
  { key: 'exam', header: 'Ujian', example: 'Ujian laporan magang', options: Object.keys(EXAM_CELLS) },
  { key: 'role', header: 'Peran', example: 'Penguji 1', options: Object.keys(ROLE_CELLS) },
  { key: 'dosen', header: 'Dosen', example: 'Ibu Made Sari', optional: true, note: 'Nama dosen persis seperti di halaman Pegawai: memilih Penguji 1 dan 2, dan Pembimbing tugas akhir. Pembimbing ujian laporan magang adalah dosen pembimbing magangnya, jadi kosongkan. Kosong: tidak diubah. Dosen yang menggantikan dosen yang sudah mengisi nilai: isi semua nilainya di baris yang sama.' },
  // The example row is a Penguji 1: its five aspects filled, the pembimbing's left empty
  ...ASPECTS.map((a): Column => {
    const pembimbing = (PEMBIMBING_ASPECTS as readonly Aspect[]).includes(a)
    const weight = pembimbing ? EXAM_WEIGHTS.pembimbing[a as keyof typeof EXAM_WEIGHTS.pembimbing] : EXAM_WEIGHTS.penguji[a as keyof typeof EXAM_WEIGHTS.penguji]
    return { key: a, header: ASPECT_LABELS[a], example: pembimbing ? '' : '80', optional: true, note: `Diisi oleh ${pembimbing ? 'Pembimbing' : 'Penguji 1 dan 2'}, bobot ${weight}%. 0 sampai 100; ujian laporan magang setelah laporan akhir diterima, tugas akhir setelah diunggah. Kosong: tidak diubah.` }
  }),
]

const nameKey = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase()
const either = (words: string[]) => `${words.slice(0, -1).join(', ')} atau ${words.at(-1)}`
// One of the cell's options, whatever the casing and spacing
const optionCell = <T>(cells: Record<string, T>, header: string) => {
  const byKey = new Map(Object.entries(cells).map(([k, v]) => [nameKey(k), v]))
  return z.string().transform((v, ctx): T => {
    const found = byKey.get(nameKey(v))
    if (found === undefined) ctx.issues.push({ code: 'custom', message: `${header} harus ${either(Object.keys(cells))}`, input: v })
    return found as T
  })
}

const NilaiRow = z.object({
  nim: z.string().trim().min(1),
  level: z.string().trim().toLowerCase().pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3')),
  exam: optionCell(EXAM_CELLS, 'Ujian'),
  role: optionCell(ROLE_CELLS, 'Peran'),
  dosen: z.string().trim().min(1).max(200).optional(),
  ...Object.fromEntries(ASPECTS.map((a) => [a, ScoreCell])) as Record<Aspect, typeof ScoreCell>,
})

// Refusals of Simpan nilai that are about the grader's dosen, named on the Dosen column
const DOSEN_CODES = new Set(['DOSEN_SAMA', 'PENGUJI_BELUM_ADA', 'NOT_A_LECTURER', 'NILAI_DIKOSONGKAN'])

/**
 * Impor nilai: every row is checked, then all go in or none (an import can't be undone). Each row is one Simpan nilai of
 * one grader (applyGrade), with its rules and its audit row; a refusal names the row. A dry run checks everything inside
 * the transaction and rolls it back.
 */
export async function importNilai(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, NILAI_COLUMNS, NilaiRow)
  const header = (key: string) => NILAI_COLUMNS.find((c) => c.key === key)!.header
  const examCell = (e: Exam) => Object.keys(EXAM_CELLS).find((k) => EXAM_CELLS[k] === e)!
  const roleCell = (r: GraderRole) => Object.keys(ROLE_CELLS).find((k) => ROLE_CELLS[k] === r)!
  // The ujian laporan pembimbing is the magang's own dosen pembimbing: a Dosen there is checked against it, not looked up
  const isPembimbingUjian = (d: { exam: Exam; role: GraderRole }) => d.exam === 'ujian_laporan' && d.role === 'pembimbing'
  const extra: ImportError[] = []
  const seen = new Set<string>()
  for (const { row, data } of valid) {
    const key = `${data.nim.toUpperCase()}|${data.level}|${data.exam}|${data.role}`
    if (seen.has(key)) extra.push({ row, column: header('nim'), message: `NIM ${data.nim} ${data.level.toUpperCase()} ${examCell(data.exam)} ${roleCell(data.role)} muncul lebih dari sekali` })
    seen.add(key)
    if (data.dosen === undefined && ASPECTS.every((a) => data[a] === undefined)) extra.push({ row, column: header('dosen'), message: 'Baris ini tidak berisi dosen atau nilai' })
  }
  const nims = [...new Set(valid.map((v) => v.data.nim.toUpperCase()))]
  const entries = nims.length
    ? await db.select({ id: studentProfiles.id, nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(inArray(sql`upper(${students.nim})`, nims))
    : []
  const entryOf = new Map(entries.map((e) => [`${e.nim.toUpperCase()}|${e.level}`, e.id]))
  // Active dosen only: a switched-off one is told apart from a typo
  const dosen = valid.some((v) => v.data.dosen && !isPembimbingUjian(v.data)) ? await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(hasDosenRole) : []
  const planned: { row: number; input: GradeBody; pembimbingName?: string }[] = []
  for (const { row, data } of valid) {
    const id = entryOf.get(`${data.nim.toUpperCase()}|${data.level}`)
    if (!id) {
      extra.push({ row, column: header('nim'), message: `Tidak ada mahasiswa ${data.nim} di program ${data.level.toUpperCase()}` })
      continue
    }
    // Another role's aspect is named on its own cell, before any write
    const wrong = ASPECTS.filter((a) => data[a] !== undefined && !aspectsOf(data.role).includes(a))
    for (const a of wrong) extra.push({ row, column: ASPECT_LABELS[a], message: `${ASPECT_LABELS[a]} diisi oleh ${(PEMBIMBING_ASPECTS as readonly Aspect[]).includes(a) ? 'Pembimbing' : 'Penguji 1 dan 2'}, bukan ${roleCell(data.role)}. Kosongkan sel ini.` })
    if (wrong.length) continue
    let dosenId: string | undefined
    if (data.dosen && !isPembimbingUjian(data)) {
      const found = dosen.filter((d) => nameKey(d.name) === nameKey(data.dosen!))
      const active = found.filter((d) => d.isActive)
      const [only] = active
      if (!only || active.length > 1) {
        extra.push({ row, column: header('dosen'), message: active.length > 1
          ? `Ada dua dosen bernama ${data.dosen}. Minta Admin Sistem mengubah nama salah satunya di halaman Pegawai, lalu impor lagi.`
          : found.length ? `Dosen ${data.dosen} tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen lain, lalu impor lagi.`
            : `Tidak ada dosen bernama ${data.dosen} di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.` })
        continue
      }
      dosenId = only.id
    }
    const scores = Object.fromEntries(ASPECTS.filter((a) => data[a] !== undefined).map((a) => [a, data[a]]))
    planned.push({ row, input: { studentProfileId: id, exam: data.exam, role: data.role, ...(dosenId && { dosenId }), scores }, ...(isPembimbingUjian(data) && data.dosen && { pembimbingName: data.dosen }) })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], NILAI_COLUMNS)

  const rollback = new Error('dry run')
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      const refused: ImportError[] = []
      for (const { row, input, pembimbingName } of planned) {
        if (pembimbingName) {
          // Accepted when it names the magang's own dosen pembimbing (nothing to change); anyone else could mean a wrong sheet
          const m = await countedMagang(tx, input.studentProfileId)
          const [pembimbing] = m ? await tx.select({ name: users.name }).from(users).where(eq(users.id, m.supervisorId)) : []
          if (pembimbing && nameKey(pembimbing.name) !== nameKey(pembimbingName)) {
            refused.push({ row, column: header('dosen'), message: `Pembimbing ujian laporan magang adalah dosen pembimbing magangnya, ${pembimbing.name}. Kosongkan kolom Dosen, atau ganti dosen pembimbingnya dulu, lalu impor lagi.` })
            continue
          }
        }
        try {
          // A new dosen named over filled nilai would empty them without a word, unlike Isi nilai's warning (SAK-97)
          await applyGrade(tx, input, actor, { keepFilled: true })
        } catch (err) {
          if (!(err instanceof AppError)) throw err
          // Every refusal comes before a write, and the whole transaction rolls back when any row is refused, so going on
          // to name the rest is safe
          refused.push({ row, ...(DOSEN_CODES.has(err.code) && { column: header('dosen') }), message: err.message })
        }
      }
      if (refused.length) throw importFailed(refused, NILAI_COLUMNS)
      if (dryRun) throw rollback
    })
  } catch (err) {
    if (err === rollback) return { imported: planned.length }
    throw mapPgError(err)
  }
  return { imported: planned.length }
}
