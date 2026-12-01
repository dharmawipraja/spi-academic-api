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
import { NilaiBody, ScoreCell, applyNilai } from './nilai.ts'
import { applyTugasAkhirNilai } from './tugas-akhir.ts'

// The Excel import of nilai (Staf Akademik): one row per program entry, found by NIM and Program (one person may hold
// several programs under one NIM). An empty cell leaves that value as it is, so a file may carry only the nilai magang.
export const NILAI_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '26FBS1001', text: true },
  { key: 'level', header: 'Program', example: 'D1', options: LEVELS.map((l) => l.toUpperCase()) },
  { key: 'magangScore', header: 'Nilai magang', example: '82', optional: true, note: '0 sampai 100; lulus bila lebih dari 0. Kosong: tidak diubah.' },
  { key: 'examiner', header: 'Dosen penguji laporan magang', example: 'Ibu Made Sari', optional: true, note: 'Nama dosen persis seperti di halaman Pegawai. Kosong: tidak diubah.' },
  { key: 'ujianLaporanScore', header: 'Nilai ujian laporan magang', example: '78', optional: true, note: 'Diisi setelah laporan akhir diterima, dengan dosen penguji. Kosong: tidak diubah.' },
  { key: 'tugasAkhirScore', header: 'Nilai tugas akhir', example: '85', optional: true, note: 'Hanya untuk program D3, setelah tugas akhir diunggah dan dosen penguji tugas akhir dipilih di aplikasi. Kosong: tidak diubah.' },
]

const NilaiRow = z.object({
  nim: z.string().trim().min(1),
  level: z.string().trim().toLowerCase().pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3')),
  magangScore: ScoreCell,
  examiner: z.string().trim().min(1).max(200).optional(),
  ujianLaporanScore: ScoreCell,
  tugasAkhirScore: ScoreCell,
})

const nameKey = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Impor nilai: every row is checked, then all go in or none (an import can't be undone). Each row is one Simpan nilai,
 * with its rules and its audit row; a refusal names the row. A dry run checks everything inside the transaction and
 * rolls it back.
 */
export async function importNilai(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, NILAI_COLUMNS, NilaiRow)
  const header = (key: string) => NILAI_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []
  const seen = new Set<string>()
  for (const { row, data } of valid) {
    const key = `${data.nim.toUpperCase()}|${data.level}`
    if (seen.has(key)) extra.push({ row, column: header('nim'), message: `NIM ${data.nim} ${data.level.toUpperCase()} muncul lebih dari sekali` })
    seen.add(key)
    if (data.magangScore === undefined && data.examiner === undefined && data.ujianLaporanScore === undefined && data.tugasAkhirScore === undefined) extra.push({ row, column: header('magangScore'), message: 'Baris ini tidak berisi nilai atau dosen penguji' })
  }
  const nims = [...new Set(valid.map((v) => v.data.nim.toUpperCase()))]
  const entries = nims.length
    ? await db.select({ id: studentProfiles.id, nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(inArray(sql`upper(${students.nim})`, nims))
    : []
  const entryOf = new Map(entries.map((e) => [`${e.nim.toUpperCase()}|${e.level}`, e.id]))
  // Active dosen only: a switched-off one is told apart from a typo
  const dosen = valid.some((v) => v.data.examiner) ? await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(hasDosenRole) : []
  const planned: { row: number; input: z.infer<typeof NilaiBody>; tugasAkhirScore?: number }[] = []
  for (const { row, data } of valid) {
    const id = entryOf.get(`${data.nim.toUpperCase()}|${data.level}`)
    if (!id) {
      extra.push({ row, column: header('nim'), message: `Tidak ada mahasiswa ${data.nim} di program ${data.level.toUpperCase()}` })
      continue
    }
    let examinerId: string | undefined
    if (data.examiner) {
      const found = dosen.filter((d) => nameKey(d.name) === nameKey(data.examiner!))
      const active = found.filter((d) => d.isActive)
      if (active.length !== 1) {
        extra.push({ row, column: header('examiner'), message: active.length > 1
          ? `Ada dua dosen bernama ${data.examiner}. Minta Admin Sistem mengubah nama salah satunya di halaman Pegawai, lalu impor lagi.`
          : found.length ? `Dosen ${data.examiner} tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen penguji lain, lalu impor lagi.`
            : `Tidak ada dosen bernama ${data.examiner} di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.` })
        continue
      }
      examinerId = active[0].id
    }
    planned.push({ row, input: { studentProfileId: id, magangScore: data.magangScore, examinerId, ujianLaporanScore: data.ujianLaporanScore }, tugasAkhirScore: data.tugasAkhirScore })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], NILAI_COLUMNS)

  const rollback = new Error('dry run')
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      const refused: ImportError[] = []
      for (const { row, input, tugasAkhirScore } of planned) {
        let step: 'nilai' | 'tugasAkhirScore' = 'nilai'
        try {
          // A row with only a nilai tugas akhir has nothing for the magang's own rules to read
          if (input.magangScore !== undefined || input.examinerId !== undefined || input.ujianLaporanScore !== undefined) await applyNilai(tx, input, actor)
          // The same rules as Simpan nilai tugas akhir: D3 only, the document in, a penguji picked
          step = 'tugasAkhirScore'
          if (tugasAkhirScore !== undefined) await applyTugasAkhirNilai(tx, { studentProfileId: input.studentProfileId, score: tugasAkhirScore }, actor)
        } catch (err) {
          if (!(err instanceof AppError)) throw err
          // The whole transaction rolls back when any row is refused, so going on to name the rest is safe
          refused.push({ row, ...(step === 'tugasAkhirScore' && { column: header('tugasAkhirScore') }), message: err.message })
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
