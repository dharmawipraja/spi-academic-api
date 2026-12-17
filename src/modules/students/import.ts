import { eq, inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { Address, AngkatanCell, CodeCell, BirthDate, BirthPlace, ASAL_OPTIONS, AsalCell, Email, GenderCell, Name, Nik, Nim, Phone, ProgramCell, Reason, StatusCell, StatusSince, WaveCell, YearCell } from '../../lib/fields.ts'
import { jurusanIdsByCode } from '../jurusan/service.ts'
import { UNUSABLE_PASSWORD_HASH } from '../../lib/passwords.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { INTAKE_WAVE_LABELS, LEVELS } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { kasirAccounts } from '../kasir/service.ts'
import { GENDER_LABELS, MANUAL_STATUSES, STUDENT_STATUS_LABELS, students } from './schema.ts'
import { nameKey } from '../../lib/text.ts'
import { STATUS_REASON_REQUIRED, assertLecturer, cameFromNotLower, cohortColumns, cohortMismatch, hasDosenRole, insertStudent, isAway, lockKelas, mapPgError, matchesCohort, nikTaken, nimTaken, storable } from './service.ts'
import type { Figures, Placement, StudentFields } from './service.ts'

// Impor mahasiswa: the sheet's columns, how each row is read, and the one transaction that adds them all

export const STUDENT_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '1001.26.09.2026', text: true, note: 'Wajib. NIM dari kasir, tidak boleh sama dengan NIM lain.' },
  { key: 'nik', header: 'NIK', example: '5171014501070001', text: true, note: 'Boleh kosong. 16 angka sesuai KTP.' },
  { key: 'name', header: 'Nama', example: 'Ayu Lestari' },
  { key: 'gender', header: 'Gender', example: 'Perempuan', options: Object.values(GENDER_LABELS) },
  { key: 'birthPlace', header: 'Tempat lahir', example: 'Denpasar', note: 'Wajib. Kota atau kabupaten kelahiran.' },
  { key: 'birthDate', header: 'Tanggal lahir', example: '2005-07-16', text: true, note: 'Wajib. Ditulis TTTT-BB-HH, contoh 2005-07-16; paling awal 1950, tidak boleh melewati hari ini.' },
  { key: 'intakeYear', header: 'Tahun masuk', example: '2026' },
  { key: 'intakeWave', header: 'Gelombang masuk', example: 'Reguler', options: Object.values(INTAKE_WAVE_LABELS), note: 'Boleh kosong (sama dengan Reguler). Harus sama dengan gelombang masuk kelasnya.', optional: true },
  { key: 'angkatan', header: 'Angkatan', example: '26', note: 'Wajib. Nomor angkatan, contoh 26.' },
  { key: 'level', header: 'Program', example: 'D1', options: ['D1', 'D2', 'D3'] },
  { key: 'jurusan', header: 'Jurusan', example: 'FBS', note: 'Kode jurusan seperti di halaman Jurusan, contoh FBS.' },
  { key: 'cameFrom', header: 'Asal', example: 'Baru', options: ASAL_OPTIONS, note: 'Boleh kosong (sama dengan Baru). Lanjut dari D1 atau D2 untuk mahasiswa yang masuk langsung ke program yang lebih tinggi; harus di bawah Program.' },
  { key: 'status', header: 'Status perkuliahan', example: 'In house', options: MANUAL_STATUSES.map((k) => STUDENT_STATUS_LABELS[k]), note: 'Magang perlu Tempat magang dan Dosen pembimbing.' },
  { key: 'statusReason', header: 'Alasan', example: '', note: 'Wajib untuk status Cuti dan Keluar; kosongkan untuk status lain.' },
  { key: 'statusSince', header: 'Sejak', example: '', text: true, note: 'Boleh kosong. Tanggal status itu mulai berlaku, ditulis TTTT-BB-HH, contoh 2026-08-01; tidak boleh melewati hari ini.' },
  { key: 'email', header: 'Email', example: '', note: 'Boleh kosong' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true, note: 'Wajib' },
  { key: 'address', header: 'Alamat', example: '', note: 'Boleh kosong. Alamat lengkap, paling panjang 500 karakter.', optional: true },
  { key: 'label', header: 'Kelas', example: '', note: 'Boleh kosong. Kode kelas seperti di halaman Kelas, contoh FBS-26A; kelasnya harus sudah ada dan cocok dengan Jurusan, Tahun masuk dan Gelombang masuk. Satu kelas boleh berisi mahasiswa D1, D2 dan D3.' },
  { key: 'ojtPartner', header: 'Tempat magang', example: '', note: 'Untuk status Magang, atau In house yang sudah kembali. Nama Mitra persis seperti di halaman Mitra.' },
  { key: 'supervisor', header: 'Dosen pembimbing', example: '', note: 'Bersama Tempat magang. Nama dosen aktif persis seperti di halaman Pegawai.' },
  { key: 'magangStart', header: 'Mulai magang', example: '', text: true, note: 'Boleh kosong. Hari pertama di Tempat magang, ditulis TTTT-BB-HH, contoh 2026-08-01. Untuk status Magang menjadi Sejak-nya.' },
  { key: 'magangEnd', header: 'Kembali dari tempat magang', example: '', text: true, note: 'Untuk In house yang sudah kembali, ditulis TTTT-BB-HH, contoh 2026-10-20. Menjadi Sejak-nya.' },
]

const RowSchema = z.object({
  nim: Nim,
  nik: Nik.optional(),
  name: Name,
  gender: GenderCell,
  birthPlace: BirthPlace,
  birthDate: BirthDate,
  address: Address.optional(),
  intakeYear: YearCell,
  intakeWave: WaveCell,
  angkatan: AngkatanCell,
  level: ProgramCell,
  cameFrom: AsalCell.optional(),
  jurusan: CodeCell,
  status: StatusCell,
  statusReason: Reason.optional(),
  statusSince: StatusSince.optional(),
  email: Email.transform(normalizeEmail).optional(),
  phone: Phone,
  label: z.string().transform((v) => v.trim().replace(/\s+/g, ' ').toUpperCase()).pipe(z.string().min(1)).optional(),
  ojtPartner: Name.optional(),
  supervisor: Name.optional(),
  magangStart: StatusSince.optional(),
  magangEnd: StatusSince.optional(),
})

// A typed name finds its record when exactly one has it, whatever the casing and spacing
const idsByName = (rows: { id: string; name: string }[]): Map<string, string[]> => {
  const map = new Map<string, string[]>()
  for (const r of rows) map.set(nameKey(r.name), [...(map.get(nameKey(r.name)) ?? []), r.id])
  return map
}

type RowData = z.output<typeof RowSchema>
type ValidRow = { row: number; data: RowData }
type Refused = { error: ImportError }
type Lookups = Awaited<ReturnType<typeof lookupsFor>>
type ImportTarget = StudentFields & Figures & { placement: Placement | null }
const header = (key: string) => STUDENT_COLUMNS.find((c) => c.key === key)!.header
const nimOf = (values: Record<string, string>) => Nim.safeParse(values.nim).data ?? ''
// readSheet gives every column, '' when empty
const emailOf = (values: Record<string, string>) => (Email.safeParse(values.email).success ? normalizeEmail(values.email ?? '') : '')
const nikOf = (values: Record<string, string>) => Nik.safeParse(values.nik ?? '').data ?? ''

/**
 * The NIM, email and NIK of every row, even one with other errors, so one upload lists them all: each said twice in the
 * sheet, or already held. A value that fails its format already has that error, so it is not also called a repeat.
 */
async function repeatsAndTaken(rows: SheetRow[]): Promise<ImportError[]> {
  const extra: ImportError[] = []
  const nims = rows.map((r) => nimOf(r.values)).filter(Boolean)
  const emails = rows.map((r) => emailOf(r.values)).filter(Boolean)
  const takenEmails = new Set(emails.length ? (await db.select({ email: users.email }).from(users).where(inArray(users.email, emails))).map((r) => r.email) : [])
  const niks = rows.map((r) => nikOf(r.values)).filter(Boolean)
  const holders = (col: typeof students.nim | typeof students.nik, vals: string[]) =>
    vals.length ? db.select({ v: col, name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(inArray(col, vals)) : []
  const takenNims = new Map((await holders(students.nim, nims)).map((r) => [r.v, r.name]))
  const takenNiks = new Map((await holders(students.nik, niks)).map((r) => [r.v, r.name]))
  const seenNiks = new Set<string>()
  const seenNims = new Set<string>()
  const seenEmails = new Set<string>()
  for (const { row, values } of rows) {
    const nim = nimOf(values)
    const email = emailOf(values)
    if (nim && seenNims.has(nim)) extra.push({ row, column: header('nim'), message: `NIM ${nim} muncul lebih dari sekali` })
    else if (nim && takenNims.has(nim)) extra.push({ row, column: header('nim'), message: nimTaken(takenNims.get(nim)).message })
    if (email && seenEmails.has(email)) extra.push({ row, column: header('email'), message: `Email ${email} muncul lebih dari sekali` })
    else if (email && takenEmails.has(email)) extra.push({ row, column: header('email'), message: 'Email sudah digunakan' })
    const nik = nikOf(values)
    if (nik && seenNiks.has(nik)) extra.push({ row, column: header('nik'), message: `NIK ${nik} muncul lebih dari sekali` })
    else if (nik && takenNiks.has(nik)) extra.push({ row, column: header('nik'), message: nikTaken(takenNiks.get(nik)).message })
    if (nik) seenNiks.add(nik)
    seenNims.add(nim)
    seenEmails.add(email)
  }
  return extra
}

/** What the rows name, looked up once: jurusan, kelas, dosen, mitra, and kasir's accounts */
async function lookupsFor(valid: ValidRow[]) {
  const jurusanByCode = await jurusanIdsByCode(valid.map((v) => v.data.jurusan))
  const labels = [...new Set(valid.flatMap((v) => v.data.label ?? []))]
  const cohortByLabel = new Map((labels.length ? await db.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(inArray(cohorts.label, labels)) : []).map((c) => [c.label, c]))
  // Every dosen, switched off too, so a name that only matches one switched off is told apart from a typo
  const dosen = valid.some((v) => v.data.supervisor) ? await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(hasDosenRole) : []
  const dosenIdsByName = idsByName(dosen.filter((d) => d.isActive))
  const inactiveDosen = new Set(dosen.filter((d) => !d.isActive).map((d) => nameKey(d.name)))
  const partnerIdsByName = idsByName(valid.some((v) => v.data.ojtPartner) ? await db.select({ id: partners.id, name: partners.name }).from(partners) : [])
  // Asked once, before the rows, on a check too: staff see which NIMs kasir doesn't know before they confirm
  const kasir = await kasirAccounts()
  return { jurusanByCode, cohortByLabel, dosenIdsByName, inactiveDosen, partnerIdsByName, kasir }
}

/** The kelas the row names, which must be of the row's jurusan, tahun masuk and gelombang; none when the cell is empty */
function kelasOf(row: number, data: RowData, jurusanId: string, cohortByLabel: Lookups['cohortByLabel']): Refused | { cohortId: string | null } {
  if (!data.label) return { cohortId: null }
  const c = cohortByLabel.get(data.label)
  if (!c) {
    return { error: { row, column: header('label'), message: `Kelas ${data.label} tidak ditemukan. Buat kelasnya di halaman Kelas, atau kosongkan kolom ${header('label')}, lalu impor lagi.` } }
  }
  if (c.jurusanId !== jurusanId || c.intakeYear !== data.intakeYear || c.intakeWave !== data.intakeWave) {
    return { error: { row, column: header('label'), message: `Kelas ${data.label} adalah kelas ${c.jurusanCode} ${c.intakeYear} ${INTAKE_WAVE_LABELS[c.intakeWave]}, tidak cocok dengan Jurusan, Tahun masuk atau Gelombang masuk di baris ini.` } }
  }
  return { cohortId: c.id }
}

/** The Tempat magang and Dosen pembimbing the row names, found by name */
function placementOf(row: number, data: RowData, found: Lookups): Refused | { ojtPartnerId: string | null; supervisorId: string | null } {
  const { dosenIdsByName, inactiveDosen, partnerIdsByName } = found
  // A Cuti or Keluar row's place and dosen would be dropped, so the row is refused before they are looked up (S-1)
  if (isAway(data.status) && (data.ojtPartner || data.supervisor)) {
    return { error: { row, column: header('status'), message: 'Tempat magang hanya untuk status Magang, atau In house yang sudah kembali.' } }
  }
  let ojtPartnerId: string | null = null
  if (data.ojtPartner) {
    // Mitra names are unique, so a name is one partner or none
    const [id] = partnerIdsByName.get(nameKey(data.ojtPartner)) ?? []
    if (!id) {
      return { error: { row, column: header('ojtPartner'), message: `Mitra ${data.ojtPartner} belum ada. Tambahkan di halaman Mitra dulu, tulis namanya sama persis.` } }
    }
    ojtPartnerId = id
  }
  let supervisorId: string | null = null
  if (data.supervisor) {
    const ids = dosenIdsByName.get(nameKey(data.supervisor)) ?? []
    const [only] = ids
    if (!only || ids.length > 1) {
      // Only Admin Sistem edits the Pegawai page (ruling R17)
      const message = ids.length
        ? `Ada dua dosen bernama ${data.supervisor}. Minta Admin Sistem mengubah nama salah satunya di halaman Pegawai, lalu impor lagi.`
        : inactiveDosen.has(nameKey(data.supervisor))
          ? `Dosen ${data.supervisor} tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen pembimbing lain di file, lalu impor lagi.`
          : `Tidak ada dosen bernama ${data.supervisor} di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.`
      return { error: { row, column: header('supervisor'), message } }
    }
    supervisorId = only
  }
  return { ojtPartnerId, supervisorId }
}

/** The status, the placement, the magang dates and Sejak, which must agree; null when they do */
function magangDatesError(row: number, data: RowData, placement: { ojtPartnerId: string | null; supervisorId: string | null }): ImportError | null {
  const { ojtPartnerId, supervisorId } = placement
  if (data.status === 'training' && !(ojtPartnerId && supervisorId)) {
    return { row, column: header('status'), message: 'Status Magang perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.' }
  }
  // An In house student's placement is a magang that already ended: it needs its Kembali, which is its Sejak
  const back = header('magangEnd')
  if (data.magangEnd && data.status !== 'in_house') {
    return { row, column: back, message: `${back} hanya untuk status In house. Kosongkan tanggalnya, atau ubah statusnya.` }
  }
  if (data.status === 'in_house' && (ojtPartnerId || supervisorId) && !data.magangEnd) {
    return { row, column: header('status'), message: `In house dengan ${[ojtPartnerId && 'Tempat magang', supervisorId && 'Dosen pembimbing'].filter(Boolean).join(' dan ')} perlu tanggal ${back}. Isi tanggalnya, atau kosongkan Tempat magang dan Dosen pembimbing.` }
  }
  if (data.magangEnd && !(ojtPartnerId && supervisorId)) {
    return { row, column: back, message: `${back} perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.` }
  }
  if (data.magangEnd && data.statusSince && data.statusSince !== data.magangEnd) {
    return { row, column: header('statusSince'), message: `Sejak harus sama dengan ${back}, atau dikosongkan.` }
  }
  if (data.magangStart && data.status !== 'training' && !data.magangEnd) {
    return { row, column: header('magangStart'), message: `Mulai magang hanya untuk status Magang, atau In house yang sudah kembali (isi juga ${back}).` }
  }
  if (data.magangStart && data.magangEnd && data.magangStart > data.magangEnd) {
    return { row, column: header('magangStart'), message: `Mulai magang tidak boleh setelah ${back}. Periksa kedua tanggalnya, lalu impor lagi.` }
  }
  // A Training row's Sejak is its magang's Mulai: one of the two may be left out
  if (data.magangStart && data.status === 'training' && data.statusSince && data.statusSince !== data.magangStart) {
    return { row, column: header('statusSince'), message: 'Sejak harus sama dengan Mulai magang, atau dikosongkan.' }
  }
  return null
}

/** One row's student, or the first thing wrong with it */
function targetOf({ row, data }: ValidRow, found: Lookups): Refused | { target: ImportTarget } {
  if (data.cameFrom && LEVELS.indexOf(data.cameFrom) >= LEVELS.indexOf(data.level)) {
    return { error: { row, column: header('cameFrom'), message: cameFromNotLower().message } }
  }
  const jurusanId = found.jurusanByCode.get(data.jurusan)
  if (!jurusanId) {
    return { error: { row, column: header('jurusan'), message: `Jurusan ${data.jurusan} tidak ditemukan. Pakai kode jurusan seperti di halaman Jurusan, lalu impor lagi.` } }
  }
  const kelas = kelasOf(row, data, jurusanId, found.cohortByLabel)
  if ('error' in kelas) return kelas
  const placement = placementOf(row, data, found)
  if ('error' in placement) return placement
  const datesError = magangDatesError(row, data, placement)
  if (datesError) return { error: datesError }
  const { cohortId } = kelas
  const { ojtPartnerId, supervisorId } = placement
  const { kasir } = found
  if (isAway(data.status) && !data.statusReason) {
    return { error: { row, column: header('statusReason'), message: STATUS_REASON_REQUIRED } }
  }
  // A blank Sejak stays empty: the first period of an imported entry may have no day until Staf Akademik know it (spec §4)
  return { target: { ...data, cameFromLevel: data.cameFrom ?? null, ...storable(kasir?.get(data.nim)), statusSince: data.magangEnd ?? data.magangStart ?? data.statusSince ?? null, statusReason: isAway(data.status) ? data.statusReason! : null, jurusanId, cohortId, nik: data.nik ?? null, address: data.address ?? null, emergencyName: null, emergencyRelation: null, emergencyPhone: null, email: data.email ?? null,
    // Training keeps them on its ongoing magang, an In house row back from it on one that ended as Kembali; Cuti and
    // Keluar rows have none (refused above)
    placement: data.status === 'training' ? { ojtPartnerId: ojtPartnerId!, supervisorId: supervisorId!, startedOn: data.magangStart ?? data.statusSince ?? null } : data.magangEnd ? { ojtPartnerId: ojtPartnerId!, supervisorId: supervisorId!, startedOn: data.magangStart ?? null, endedOn: data.magangEnd } : null } }
}

/** All the rows' students in one transaction, each with its audit row */
async function addImported(targets: ImportTarget[], actor: Actor) {
  try {
    await db.transaction(async (tx) => {
      // The dosen were looked up before this transaction: one switched off since then must not get a student
      for (const id of [...new Set(targets.flatMap((t) => (t.placement ? [t.placement.supervisorId] : [])))].sort()) await assertLecturer(tx, id)
      // The kelas were matched by name before this transaction; one whose gelombang changed since (it was empty) no longer fits
      const kelas = await lockKelas(tx, targets.map((t) => t.cohortId))
      for (const t of targets) if (t.cohortId && !(kelas.get(t.cohortId) && matchesCohort(kelas.get(t.cohortId)!, t))) throw cohortMismatch()
      // Mulai is the row's Mulai magang, or Sejak for Training; unknown when the sheet has neither
      // One row per student, so each one's Riwayat perubahan names who imported it; kasir's figures are left out, as on create
      for (const t of targets) {
        const { id, classesJoined } = await insertStudent(tx, { ...t, passwordHash: UNUSABLE_PASSWORD_HASH, fromImport: true }, actor)
        // The row already names the Tempat magang and Dosen pembimbing as the sheet typed them
        const { totalFee: _, paidAmount: __, placement: ___, ...fields } = t
        await recordAudit({ actorId: actor.id, action: 'student.imported', entityType: 'student', entityId: id, after: { ...fields, ...(classesJoined && { classesJoined }) }, ip: actor.ip }, tx)
      }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function importStudents(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, STUDENT_COLUMNS, RowSchema)
  const extra = await repeatsAndTaken(rows)
  const found = await lookupsFor(valid)
  const targets: ImportTarget[] = []
  for (const v of valid) {
    const r = targetOf(v, found)
    if ('error' in r) extra.push(r.error)
    else targets.push(r.target)
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], STUDENT_COLUMNS)
  const warnings = found.kasir
    ? targets.filter((t) => t.paidAmount === null).map((t) => `NIM ${t.nim} belum ada di kasir; data pembayarannya belum bisa ditampilkan`)
    : ['Kasir tidak bisa dihubungi, jadi NIM belum dicek ke kasir']
  const warned = warnings.length ? { warnings } : {}
  if (dryRun) return { imported: targets.length, preview: targets.map((t) => `${t.nim} · ${t.name}`), ...warned }

  await addImported(targets, actor)
  return { imported: targets.length, ...warned }
}
