import { and, asc, count, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { driveFileUrl } from '../../lib/google-drive.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { jurusan } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { currentPeriod } from '../students/periods.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { assertLecturer, hasDosenRole, mapPgError } from '../students/service.ts'
import { latestMagang, magang, tugasAkhir } from './schema.ts'

export const passed = (score: number | null): boolean => score !== null && score > 0

// 0 to 100, at most two decimals (numeric(5,2))
export const Score = z.number().min(0, 'Nilai paling kecil 0').max(100, 'Nilai paling besar 100')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, 'Nilai paling banyak dua angka di belakang koma')

// Only the fields sent change; null clears one
// A dosen gives only their own nilai (the owner, 2026-11-28; SPI 2026-12-01): the pembimbing the nilai magang, the dosen
// penguji laporan magang the nilai ujian laporan magang, the dosen penguji tugas akhir (D3) the nilai tugas akhir. Staf
// Akademik picks the penguji, so neither is in this body.
export const DosenNilaiBody = z.object({
  studentProfileId: z.uuid(),
  magangScore: Score.nullable().optional(),
  ujianLaporanScore: Score.nullable().optional(),
  tugasAkhirScore: Score.nullable().optional(),
}).strict().openapi('DosenNilaiBody')

export const NilaiBody = z.object({
  studentProfileId: z.uuid(),
  magangScore: Score.nullable().optional(),
  // An active dosen, the dosen penguji laporan magang
  examinerId: z.uuid().nullable().optional(),
  ujianLaporanScore: Score.nullable().optional(),
}).strict().openapi('NilaiBody')

// The latest magang's two nilai and its dosen penguji, as the student page shows them
export const Nilai = z.object({
  magangScore: z.number().nullable(),
  examiner: z.object({ id: z.string(), name: z.string() }).nullable(),
  ujianLaporanScore: z.number().nullable(),
}).openapi('Nilai')
export type Nilai = z.infer<typeof Nilai>

const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const nilaiError = (code: string, message: string) => new AppError(409, code, message)

const score = (v: string | null): number | null => (v === null ? null : Number(v))

/** The magang an entry counts: its own latest, or after Naik program the earlier entry's (latest_magang); null when none */
export async function countedMagang(tx: DbOrTx, profileId: string) {
  const [m] = await tx.select({ row: magang }).from(latestMagang).innerJoin(magang, eq(magang.id, latestMagang.magangId)).where(eq(latestMagang.studentProfileId, profileId))
  return m?.row ?? null
}

/** The counted magang's nilai and dosen penguji, or all empty when the entry has no magang */
export async function nilaiOf(tx: DbOrTx, profileId: string): Promise<Nilai> {
  const counted = await countedMagang(tx, profileId)
  const [m] = counted
    ? await tx.select({ magangScore: magang.magangScore, examinerId: magang.ujianLaporanExaminerId, examinerName: users.name, ujianLaporanScore: magang.ujianLaporanScore })
      .from(magang).leftJoin(users, eq(users.id, magang.ujianLaporanExaminerId)).where(eq(magang.id, counted.id))
    : []
  if (!m) return { magangScore: null, examiner: null, ujianLaporanScore: null }
  return { magangScore: score(m.magangScore), examiner: m.examinerId ? { id: m.examinerId, name: m.examinerName! } : null, ujianLaporanScore: score(m.ujianLaporanScore) }
}

/**
 * Simpan nilai on the entry's counted magang (countedMagang), which must have ended Kembali: nilai magang, the dosen
 * penguji laporan magang and nilai ujian laporan magang (which needs the laporan and that penguji). Locked once the entry
 * is Lulus or Naik program, so a Lulus never stands on a nilai changed after it; Urungkan lulus opens it again. A dosen's
 * own nilai go through tugas-akhir.ts saveDosenNilai, into applyNilai with their id.
 */
export async function saveNilai(input: z.infer<typeof NilaiBody>, actor: Actor): Promise<Nilai> {
  try {
    return await db.transaction(async (tx) => {
      // The rounds lock, then the entry: the order Luluskan and every wisuda write take
      await lockRounds(tx)
      return applyNilai(tx, input, actor)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

// One entry's Simpan nilai inside the caller's transaction, which holds the rounds lock; every refusal comes before a write.
// With `dosenId` it is that dosen's own nilai: the nilai magang only as the magang's pembimbing, the nilai ujian laporan
// magang only as its penguji; anything else is not found, so a dosen learns nothing about other students.
export async function applyNilai(tx: DbOrTx, input: z.infer<typeof NilaiBody>, actor: Actor, dosenId?: string): Promise<Nilai> {
  const { studentProfileId: id } = input
  const [entry] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
  if (!entry) throw studentNotFound()
  if (dosenId) {
    const own = await countedMagang(tx, id)
    // Their student first (as pembimbing or penguji), then each nilai sent must be their part
    const mine = own && (own.supervisorId === dosenId || own.ujianLaporanExaminerId === dosenId)
      && (input.magangScore === undefined || own.supervisorId === dosenId) && (input.ujianLaporanScore === undefined || own.ujianLaporanExaminerId === dosenId)
    if (!mine) throw studentNotFound()
  }
  const { status } = await currentPeriod(tx, id)
  if (status === 'lulus') throw nilaiError('NILAI_TERKUNCI', 'Sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.')
  if (status === 'naik_program') throw nilaiError('NILAI_TERKUNCI', 'Sudah Naik program. Isi nilai di data programnya yang baru.')
  const m = await countedMagang(tx, id)
  if (!m || m.endedAs !== 'kembali') {
    throw nilaiError('MAGANG_BELUM_KEMBALI', m && !m.endedAs
      ? 'Masih magang. Catat Kembali dari tempat magang dulu, lalu isi nilainya.'
      : 'Belum ada magang yang selesai (Kembali dari tempat magang), jadi belum ada nilai untuk diisi.')
  }
  if (input.examinerId) await assertLecturer(tx, input.examinerId)

  const wanted = {
    magangScore: input.magangScore === undefined ? score(m.magangScore) : input.magangScore,
    examinerId: input.examinerId === undefined ? m.ujianLaporanExaminerId : input.examinerId,
    ujianLaporanScore: input.ujianLaporanScore === undefined ? score(m.ujianLaporanScore) : input.ujianLaporanScore,
  }
  if (wanted.ujianLaporanScore !== null && !m.laporanDriveId) throw nilaiError('LAPORAN_BELUM_ADA', 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu, lalu isi nilai ujian laporan magang.')
  if (wanted.ujianLaporanScore !== null && !wanted.examinerId) throw nilaiError('PENGUJI_BELUM_ADA', 'Pilih dosen penguji dulu, lalu isi nilai ujian laporan magang.')

  const before = { magangScore: score(m.magangScore), examinerId: m.ujianLaporanExaminerId, ujianLaporanScore: score(m.ujianLaporanScore) }
  const keys = (Object.keys(wanted) as (keyof typeof wanted)[]).filter((k) => wanted[k] !== before[k])
  if (keys.length) {
    const now = new Date()
    const changed = (k: keyof typeof wanted) => keys.includes(k)
    await tx.update(magang).set({
      magangScore: wanted.magangScore?.toString() ?? null,
      ujianLaporanExaminerId: wanted.examinerId,
      ujianLaporanScore: wanted.ujianLaporanScore?.toString() ?? null,
      // Who entered a nilai and when: kept while it stays, cleared with it
      ...(changed('magangScore') && { magangScoredById: wanted.magangScore === null ? null : actor.id, magangScoredAt: wanted.magangScore === null ? null : now }),
      ...(changed('ujianLaporanScore') && { ujianLaporanScoredById: wanted.ujianLaporanScore === null ? null : actor.id, ujianLaporanScoredAt: wanted.ujianLaporanScore === null ? null : now }),
      updatedAt: now,
    }).where(eq(magang.id, m.id))
    await recordAudit({
      actorId: actor.id, action: 'magang.nilai_saved', entityType: 'student', entityId: id,
      before: Object.fromEntries(keys.map((k) => [k, before[k]])), after: { magangId: m.id, ...Object.fromEntries(keys.map((k) => [k, wanted[k]])) }, ip: actor.ip,
    }, tx)
  }
  return nilaiOf(tx, id)
}

// What a dosen sees of a student to grade: no payment or wisuda data, the laporan only as its penguji and the tugas akhir
// only as its penguji
export const NilaiStudent = z.object({
  id: z.string(),
  nim: z.string(),
  name: z.string(),
  jurusan: z.object({ code: z.string(), name: z.string() }),
  level: z.string(),
  ojtPartner: z.string(),
  // The Kembali dari tempat magang day
  returnedOn: z.string().nullable(),
  // Which nilai are this dosen's to give: nilai magang, nilai ujian laporan magang, nilai tugas akhir (D3)
  pembimbing: z.boolean(),
  penguji: z.boolean(),
  pengujiTugasAkhir: z.boolean(),
  laporan: z.object({ name: z.string(), url: z.string(), receivedOn: z.string() }).nullable(),
  tugasAkhir: z.object({ name: z.string(), url: z.string(), receivedOn: z.string() }).nullable(),
  magangScore: z.number().nullable(),
  ujianLaporanScore: z.number().nullable(),
  tugasAkhirScore: z.number().nullable(),
}).openapi('NilaiStudent')
export type NilaiStudent = z.infer<typeof NilaiStudent>

/**
 * A dosen's students to grade: In house and back from their counted magang, which they supervised (nilai magang), whose
 * laporan they examine (nilai ujian laporan magang) or whose D3 tugas akhir they examine (nilai tugas akhir), once that
 * document is in. Those still missing one of this dosen's nilai come first, then by name.
 */
export async function nilaiStudentsOf(dosenId: string, q: { page: number; pageSize: number }) {
  const mineAsPembimbing = eq(magang.supervisorId, dosenId)
  const mineAsPenguji = and(eq(magang.ujianLaporanExaminerId, dosenId), isNotNull(magang.laporanDriveId))
  const mineAsPengujiTugasAkhir = and(eq(tugasAkhir.examinerId, dosenId), isNotNull(tugasAkhir.driveId))
  const where = and(eq(currentPeriods.status, 'in_house'), eq(magang.endedAs, 'kembali'), or(mineAsPembimbing, mineAsPenguji, mineAsPengujiTugasAkhir))
  const todo = sql<boolean>`(${magang.supervisorId} = ${dosenId} and ${magang.magangScore} is null) or (${magang.ujianLaporanExaminerId} = ${dosenId} and ${magang.laporanDriveId} is not null and ${magang.ujianLaporanScore} is null)
    or (${tugasAkhir.examinerId} = ${dosenId} and ${tugasAkhir.driveId} is not null and ${tugasAkhir.score} is null)`
  const [{ total }] = await db.select({ total: count() }).from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    .leftJoin(tugasAkhir, eq(tugasAkhir.studentProfileId, studentProfiles.id))
    .where(where)
  const rows = await db
    .select({
      id: studentProfiles.id, nim: students.nim, name: users.name, jurusan: { code: jurusan.code, name: jurusan.name }, level: studentProfiles.level,
      ojtPartner: partners.name, returnedOn: magang.endedOn, supervisorId: magang.supervisorId, examinerId: magang.ujianLaporanExaminerId,
      laporanDriveId: magang.laporanDriveId, laporanName: magang.laporanName, laporanReceivedOn: magang.laporanReceivedOn,
      magangScore: magang.magangScore, ujianLaporanScore: magang.ujianLaporanScore,
      ta: { examinerId: tugasAkhir.examinerId, driveId: tugasAkhir.driveId, name: tugasAkhir.name, receivedOn: tugasAkhir.receivedOn, score: tugasAkhir.score },
    })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    .innerJoin(partners, eq(partners.id, latestMagang.partnerId))
    .leftJoin(tugasAkhir, eq(tugasAkhir.studentProfileId, studentProfiles.id))
    .where(where)
    .orderBy(desc(todo), asc(users.name), asc(students.nim), asc(studentProfiles.id))
    .limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  const items: NilaiStudent[] = rows.map((r) => {
    const penguji = r.examinerId === dosenId && r.laporanDriveId !== null
    const { ta } = r
    const pengujiTugasAkhir = ta?.examinerId === dosenId && !!ta.driveId
    return {
      id: r.id, nim: r.nim, name: r.name, jurusan: r.jurusan, level: r.level, ojtPartner: r.ojtPartner, returnedOn: r.returnedOn,
      pembimbing: r.supervisorId === dosenId, penguji, pengujiTugasAkhir,
      laporan: penguji && r.laporanDriveId && r.laporanName && r.laporanReceivedOn ? { name: r.laporanName, url: driveFileUrl(r.laporanDriveId), receivedOn: r.laporanReceivedOn } : null,
      tugasAkhir: pengujiTugasAkhir && ta.driveId && ta.name && ta.receivedOn ? { name: ta.name, url: driveFileUrl(ta.driveId), receivedOn: ta.receivedOn } : null,
      magangScore: score(r.magangScore), ujianLaporanScore: score(r.ujianLaporanScore), tugasAkhirScore: score(ta?.score ?? null),
    }
  })
  return { items, page: q.page, pageSize: q.pageSize, total }
}

// The Excel import of nilai (Staf Akademik): one row per program entry, found by NIM and Program (one person may hold
// several programs under one NIM). An empty cell leaves that value as it is, so a file may carry only the nilai magang.
export const NILAI_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '26FBS1001', text: true },
  { key: 'level', header: 'Program', example: 'D1', options: LEVELS.map((l) => l.toUpperCase()) },
  { key: 'magangScore', header: 'Nilai magang', example: '82', optional: true, note: '0 sampai 100; lulus bila lebih dari 0. Kosong: tidak diubah.' },
  { key: 'examiner', header: 'Dosen penguji', example: 'Ibu Made Sari', optional: true, note: 'Nama dosen persis seperti di halaman Pegawai. Kosong: tidak diubah.' },
  { key: 'ujianLaporanScore', header: 'Nilai ujian laporan magang', example: '78', optional: true, note: 'Diisi setelah laporan akhir diterima, dengan dosen penguji. Kosong: tidak diubah.' },
]

export const SCORE_MESSAGE = 'Nilai harus angka 0 sampai 100, paling banyak dua angka di belakang koma'
// A comma is read as the decimal point, as staff type it in Excel ("54,5")
export const ScoreCell = z.string().trim().transform((v) => Number(v.replace(',', '.')))
  .refine((v) => Number.isFinite(v) && v >= 0 && v <= 100 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, SCORE_MESSAGE).optional()
const NilaiRow = z.object({
  nim: z.string().trim().min(1),
  level: z.string().trim().toLowerCase().pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3')),
  magangScore: ScoreCell,
  examiner: z.string().trim().min(1).max(200).optional(),
  ujianLaporanScore: ScoreCell,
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
    if (data.magangScore === undefined && data.examiner === undefined && data.ujianLaporanScore === undefined) extra.push({ row, column: header('magangScore'), message: 'Baris ini tidak berisi nilai atau dosen penguji' })
  }
  const nims = [...new Set(valid.map((v) => v.data.nim.toUpperCase()))]
  const entries = nims.length
    ? await db.select({ id: studentProfiles.id, nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(inArray(sql`upper(${students.nim})`, nims))
    : []
  const entryOf = new Map(entries.map((e) => [`${e.nim.toUpperCase()}|${e.level}`, e.id]))
  // Active dosen only: a switched-off one is told apart from a typo
  const dosen = valid.some((v) => v.data.examiner) ? await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(hasDosenRole) : []
  const planned: { row: number; input: z.infer<typeof NilaiBody> }[] = []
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
    planned.push({ row, input: { studentProfileId: id, magangScore: data.magangScore, examinerId, ujianLaporanScore: data.ujianLaporanScore } })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], NILAI_COLUMNS)

  const rollback = new Error('dry run')
  try {
    await db.transaction(async (tx) => {
      await lockRounds(tx)
      const refused: ImportError[] = []
      for (const { row, input } of planned) {
        try {
          await applyNilai(tx, input, actor)
        } catch (err) {
          if (!(err instanceof AppError)) throw err
          // Refusals come before a row's writes, so the transaction can go on to name the rest
          refused.push({ row, message: err.message })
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
