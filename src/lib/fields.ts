import { z } from '@hono/zod-openapi'
import { LEVELS } from '../types.ts'
import { witaDate } from './time.ts'
import type { Level } from '../types.ts'
import { MANUAL_STATUSES, STUDENT_STATUS_LABELS } from '../modules/students/schema.ts'
import type { Gender, StudentStatus } from '../modules/students/schema.ts'

export const Name = z.string().trim().min(1).max(200)

// The WITA day a status began: today or earlier. A later day would change the status today anyway, so it's refused
// (the owner on 2026-11-14, over scheduling the change)
// A status (or Status alumni) begins on the day staff record it or earlier (the owner, 2026-11-14); a year before 2000 is a
// typo such as 0202, and year 0 is one Postgres can't store
export const StatusSince = z.iso
  .date('Tanggal ditulis TTTT-BB-HH, contoh 2026-08-01')
  // Only on a well-formed date, so text such as 01/08/2026 gets the format message alone
  .refine((d) => d >= '2000-01-01', { error: 'Tanggal Sejak paling awal 1 Januari 2000; periksa tahunnya', when: (p) => !p.issues.length })
  .refine((d) => d <= witaDate(new Date()), { error: 'Tanggal Sejak tidak boleh melewati hari ini', when: (p) => !p.issues.length })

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

// Generated NIMs look like 26FBS2001; legacy ones may carry dots, slashes or hyphens. No '@' (login reads that as an email) and no spaces
export const Nim = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9./-]{2,19}$/, 'NIM hanya boleh huruf, angka, titik, garis miring atau tanda hubung, 3-20 karakter')

// 16 digits as on the KTP
export const Nik = z.string().trim().regex(/^\d{16}$/, 'NIK harus 16 angka')

const ANGKATAN = 'Angkatan harus angka 1-999, contoh 25'
export const Angkatan = z.number(ANGKATAN).int(ANGKATAN).min(1, ANGKATAN).max(999, ANGKATAN)
export const AngkatanCell = z.coerce.number(ANGKATAN).pipe(Angkatan)

export const YearCell = z.coerce.number('Tahun tidak valid').int('Tahun tidak valid').min(2000, 'Tahun tidak valid').max(2100, 'Tahun tidak valid')

export const ProgramCell = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.enum(LEVELS, 'Program harus D1, D2 atau D3'))
  .transform((v): Level => v)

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

const GENDER_WORDS: Record<string, Gender> = { 'laki-laki': 'l', l: 'l', perempuan: 'p', p: 'p' }
export const GenderCell = z
  .string()
  .transform((v, ctx): Gender => {
    const g = GENDER_WORDS[lower(v)]
    if (!g) ctx.issues.push({ code: 'custom', message: 'Gender harus Laki-laki atau Perempuan', input: v })
    return g
  })

// Why a status was given: Cuti, Keluar, Tidak ikut, Keluar wisuda
export const Reason = z.string().trim().min(1, 'Alasan wajib diisi').max(300)

const MANUAL_LABELS = MANUAL_STATUSES.map((k) => STUDENT_STATUS_LABELS[k])
const STATUS_BY_LABEL = new Map(MANUAL_STATUSES.map((k) => [STUDENT_STATUS_LABELS[k].toLowerCase(), k as StudentStatus]))
export const StatusCell = z
  .string()
  .transform((v, ctx): StudentStatus => {
    const st = STATUS_BY_LABEL.get(lower(v))
    if (!st) ctx.issues.push({ code: 'custom', message: `Status harus salah satu: ${MANUAL_LABELS.join(', ')}`, input: v })
    return st!
  })

const MAX_RUPIAH = 1_000_000_000_000
// Excel-style amounts: "Rp 4.500.000" and "4,500,000" both mean 4500000; a blank cell is null (belum diisi), never 0
export const RupiahCellOrBlank = z
  .string()
  .optional()
  .transform((v, ctx): number | null => {
    const text = (v ?? '').replace(/rp|\s/gi, '')
    if (text === '') return null
    // Plain digits or 3-digit groups only: any decimal part is an error, never silently multiplied
    const n = /^\d+$/.test(text) || /^\d{1,3}([.,]\d{3})+$/.test(text) ? Number(text.replace(/[.,]/g, '')) : NaN
    if (!(n <= MAX_RUPIAH)) ctx.issues.push({ code: 'custom', message: 'Harus angka rupiah, contoh 4500000', input: v })
    return n
  })
