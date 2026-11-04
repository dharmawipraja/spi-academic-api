import { z } from '@hono/zod-openapi'
import { LEVELS } from '../types.ts'
import type { Level } from '../types.ts'

export const Name = z.string().trim().min(1).max(200)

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

export const LevelCell = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.enum(LEVELS, 'Jenjang harus D1, D2 atau D3'))
  .transform((v): Level => v)

export const YearCell = z.coerce.number('Tahun tidak valid').int('Tahun tidak valid').min(2000, 'Tahun tidak valid').max(2100, 'Tahun tidak valid')
