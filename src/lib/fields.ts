import { z } from '@hono/zod-openapi'
import { INTAKE_WAVES, LEVELS } from '../types.ts'
import { witaDate } from './time.ts'
import type { Level } from '../types.ts'
import { GENDER_LABELS, MANUAL_STATUSES, STUDENT_STATUS_LABELS } from '../modules/students/schema.ts'
import type { Gender, StudentStatus } from '../modules/students/schema.ts'

export const Name = z.string().trim().min(1).max(200)

// The WITA day a status began: today or earlier. A later day would change the status today anyway, so it's refused
// (the owner on 2026-11-14, over scheduling the change)
// A status (or Status alumni) begins on the day staff record it or earlier (the owner, 2026-11-14); a year before 2000 is a
// typo such as 0202, and year 0 is one Postgres can't store
export const StatusSince = z.iso
  .date('Tanggal ditulis TTTT-BB-HH, contoh 2026-08-01')
  // Only on a well-formed date, so text such as 01/08/2026 gets the format message alone
  // Neutral words (M-22): the same day field is Sejak, Mulai magang, Tanggal kembali, the day of a move and import columns
  .refine((d) => d >= '2000-01-01', { error: 'Tanggal paling awal 1 Januari 2000.', when: (p) => !p.issues.length })
  .refine((d) => d <= witaDate(new Date()), { error: 'Tanggal tidak boleh melewati hari ini.', when: (p) => !p.issues.length })

// Tanggal lahir: from 1950, up to today (WITA)
// A blank cell has no input: left to the sheet's own "Wajib diisi"
export const BirthDate = z.iso
  .date({ error: (i) => (i.input === undefined ? undefined : 'Tanggal ditulis TTTT-BB-HH, contoh 2005-07-16') })
  .refine((d) => d >= '1950-01-01', { error: 'Tanggal lahir paling awal 1 Januari 1950.', when: (p) => !p.issues.length })
  .refine((d) => d <= witaDate(new Date()), { error: 'Tanggal lahir tidak boleh melewati hari ini.', when: (p) => !p.issues.length })
export const BirthPlace = z.string().trim().min(1).max(100)
// Alamat, optional for now (SAK-63): one free-text field for the whole address; blank is none
export const Address = z.string().trim().max(500, 'Alamat paling panjang 500 karakter').transform((v) => v || null)
// A Mitra's PIC (person in charge), the name alone (owner, 2026-12-21); blank is none
export const PicName = z.string().trim().max(200, 'Nama PIC paling panjang 200 karakter').transform((v) => v || null)
// Kontak darurat (SAK-10), optional; blank is none. The three together or none is checked on save (KONTAK_DARURAT_TIDAK_LENGKAP).
export const EmergencyName = z.string().trim().max(200, 'Nama kontak darurat paling panjang 200 karakter').transform((v) => v || null)
export const EmergencyRelation = z.string().trim().max(50, 'Hubungan kontak darurat paling panjang 50 karakter').transform((v) => v || null)

// The jurusan's name in Indonesian (the Bidang Studi on the transkrip); null clears it
export const NameIndonesian = z.string().trim().min(1).max(120).nullable().optional()

// A list filter in a query string: one key arrives as a string, a repeated key as an array
export const many = <T extends z.ZodType>(item: T) => z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(item).optional())

// Trim first: admins paste emails with stray spaces
export const Email = z.string().trim().max(200).pipe(z.email())

// Spreadsheets drop the leading 0 of a phone number (8123... instead of 0812...) and people type 62... for +62...
export const Phone = z
  .string()
  .transform((v) => v.replace(/[\s\-.()]/g, ''))
  .transform((v) => (v.startsWith('8') ? `0${v}` : v.startsWith('62') ? `+${v}` : v))
  .pipe(z.string().regex(/^(\+62|0)\d{8,13}$/, 'Nomor HP tidak valid'))
// The kontak darurat's No HP: as a No HP, blank is none
export const EmergencyPhone = z.string().trim().transform((v) => v || null).pipe(z.union([z.null(), Phone]))

// NIMs follow SPI's format, e.g. 1666.24.07.2023 (number, angkatan, month, intake year); legacy ones may carry dots, slashes or hyphens. No '@' (login reads that as an email) and no spaces
export const Nim = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9./-]{2,19}$/, 'NIM hanya boleh huruf, angka, titik, garis miring atau tanda hubung, 3-20 karakter')

// Staff's own kelas code, shown as typed and unique across the system (owner, 2026-11-26): runs of spaces become one,
// and the database check (cohorts_label_format) uses the same pattern
const KELAS_CODE_PATTERN = /^[A-Z0-9](?:[A-Z0-9-]| (?=[A-Z0-9-]))*$/
const KELAS_CODE_MESSAGE = 'Kelas 1-12 karakter: huruf, angka, spasi atau tanda hubung, diawali huruf atau angka'
export const KelasCode = z
  .string()
  .transform((v) => v.trim().replace(/\s+/g, ' ').toUpperCase())
  .pipe(z.string().max(12, KELAS_CODE_MESSAGE).regex(KELAS_CODE_PATTERN, KELAS_CODE_MESSAGE))

// 16 digits as on the KTP
export const Nik = z.string().trim().regex(/^\d{16}$/, 'NIK harus 16 angka')

const ANGKATAN = 'Angkatan harus angka 1-999, contoh 25'
export const Angkatan = z.number(ANGKATAN).int(ANGKATAN).min(1, ANGKATAN).max(999, ANGKATAN)
export const AngkatanCell = z.coerce.number(ANGKATAN).pipe(Angkatan)

export const YearCell = z.coerce.number('Tahun tidak valid').int('Tahun tidak valid').min(2000, 'Tahun tidak valid').max(2100, 'Tahun tidak valid')

// A blank cell is Reguler (the usual intake); otherwise the label, any case
export const WaveCell = z
  .string()
  .optional()
  .transform((v) => (v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_') || 'reguler')
  .pipe(z.enum(INTAKE_WAVES, 'Gelombang masuk harus Reguler atau Non-reguler'))

export const ProgramCell = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3'))

// A code typed in a cell (a jurusan's, a mata kuliah's): trimmed and in capitals, as the codes are kept
export const CodeCell = z.string().trim().toUpperCase().min(1)

const SEMESTER_MESSAGE = 'Semester harus angka 1 atau lebih'
export const SemesterCell = z.coerce.number(SEMESTER_MESSAGE).int(SEMESTER_MESSAGE).min(1, SEMESTER_MESSAGE)

const lower = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase()

// Asal: a blank cell or Baru means no earlier program; "Lanjut dari D1" names the lower program the student came from
export const ASAL_OPTIONS = ['Baru', 'Lanjut dari D1', 'Lanjut dari D2'] as const
export const AsalCell = z
  .string()
  .transform((v, ctx): Level | null => {
    const w = lower(v)
    if (!w || w === 'baru') return null
    const m = /^lanjut dari (d[12])$/.exec(w)
    if (!m) ctx.issues.push({ code: 'custom', message: `Asal harus salah satu: ${ASAL_OPTIONS.join(', ')}`, input: v })
    return m?.[1] as Level
  })

// A Map, so a cell like "constructor" finds nothing instead of an object's own property: the label or its letter, any case
const GENDER_WORDS = new Map<string, Gender>(Object.entries(GENDER_LABELS).flatMap(([g, label]) => [[label.toLowerCase(), g as Gender], [g, g as Gender]]))
export const GenderCell = z
  .string()
  .transform((v, ctx): Gender => {
    const g = GENDER_WORDS.get(lower(v))
    if (g) return g
    ctx.issues.push({ code: 'custom', message: 'Gender harus Laki-laki atau Perempuan', input: v })
    return z.NEVER
  })

// Why a status was given: Cuti, Keluar, Tidak ikut, Batal wisuda
export const Reason = z.string().trim().min(1, 'Alasan wajib diisi').max(300)

const MANUAL_LABELS = MANUAL_STATUSES.map((k) => STUDENT_STATUS_LABELS[k])
// 'training': the label before 2026-11-28, so a file filled in before the rename still imports
const STATUS_BY_LABEL = new Map([...MANUAL_STATUSES.map((k) => [STUDENT_STATUS_LABELS[k].toLowerCase(), k as StudentStatus] as const), ['training', 'training' as StudentStatus] as const])
export const StatusCell = z
  .string()
  .transform((v, ctx): StudentStatus => {
    const st = STATUS_BY_LABEL.get(lower(v))
    if (!st) ctx.issues.push({ code: 'custom', message: `Status harus salah satu: ${MANUAL_LABELS.join(', ')}`, input: v })
    return st!
  })
