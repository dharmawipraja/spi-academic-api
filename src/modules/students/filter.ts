import { and, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { LEVELS } from '../../types.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { genderEnum, studentProfiles, studentStatusEnum } from './schema.ts'

const Angkatan = z.string().regex(/^\d{4}-(ganjil|genap)$/)
const Level = z.enum(LEVELS)
const Status = z.enum(studentStatusEnum.enumValues)
const Payment = z.enum(['lunas', 'belum'])
const Gender = z.enum(genderEnum.enumValues)

export const StudentFilter = z.object({
  search: z.string().max(200).optional(),
  angkatan: z.array(Angkatan).optional(),
  level: z.array(Level).optional(),
  jurusan: z.array(z.string().max(20)).optional(),
  status: z.array(Status).optional(),
  payment: z.array(Payment).optional(),
  gender: z.array(Gender).optional(),
  supervisor: z.array(z.uuid()).optional(),
}).openapi('StudentFilter')
export type StudentFilter = z.infer<typeof StudentFilter>

// A single query key arrives as a string and repeated keys as an array
const many = <T extends z.ZodType>(item: T) => z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(item).optional())

export const StudentFilterQuery = z.object({
  search: z.string().max(200).optional(),
  angkatan: many(Angkatan),
  level: many(Level),
  jurusan: many(z.string().max(20)),
  status: many(Status),
  payment: many(Payment),
  gender: many(Gender),
  supervisor: many(z.uuid()),
})

export type FacetKey = 'angkatan' | 'level' | 'jurusan' | 'status' | 'payment' | 'gender' | 'supervisor'

export const angkatanOf = sql<string>`${studentProfiles.intakeYear} || '-' || ${studentProfiles.intakeTerm}`
export const paymentOf = sql<string>`case when ${studentProfiles.outstandingBalance} = 0 then 'lunas' else 'belum' end`

/** Search and facets are ANDed, a facet's options ORed. `except` leaves one facet out, for its own counts. */
export function studentWhere(f: StudentFilter, except?: FacetKey): SQL | undefined {
  const term = f.search?.trim() ? `%${f.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const pick = <K extends FacetKey>(key: K) => (key === except || !f[key]?.length ? undefined : f[key])
  const angkatan = pick('angkatan')
  const level = pick('level')
  const jur = pick('jurusan')
  const status = pick('status')
  const payment = pick('payment')
  const gender = pick('gender')
  const supervisor = pick('supervisor')
  return and(
    term ? or(ilike(users.name, term), ilike(studentProfiles.nim, term)) : undefined,
    angkatan ? inArray(angkatanOf, angkatan) : undefined,
    level ? inArray(studentProfiles.level, level) : undefined,
    jur ? inArray(jurusan.code, jur) : undefined,
    status ? inArray(studentProfiles.status, status) : undefined,
    payment ? inArray(paymentOf, payment) : undefined,
    gender ? inArray(studentProfiles.gender, gender) : undefined,
    supervisor ? inArray(studentProfiles.supervisorId, supervisor) : undefined,
  )
}
