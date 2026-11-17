import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { studentProfiles } from '../students/schema.ts'
import { magang, magangPlaces } from './schema.ts'

// The Magang page's three lists: Belum magang, Sedang magang, Menunggu laporan
export const MAGANG_STATES = ['belum', 'sedang', 'menunggu_laporan'] as const
export const MagangState = z.enum(MAGANG_STATES).openapi('MagangState')
export type MagangState = z.infer<typeof MagangState>

// The last magang step Batalkan can undo: Batalkan mulai magang, pindah, selesai magang or berhenti magang
export const MagangUndoStep = z.enum(['mulai', 'pindah', 'selesai', 'berhenti']).openapi('MagangUndoStep')
export type MagangUndoStep = z.infer<typeof MagangUndoStep>

// A column of the profile's latest magang; the query around it selects from (or updates) student_profiles, unaliased.
// Each subquery is its own sql inside the parentheses: drizzle strips the table from a selected expression's top-level
// columns when the select has no join, which would turn "magang.student_profile_id = student_profiles.id" into "= id".
const latest = (column: AnyPgColumn) =>
  sql<string | null>`(${sql`select ${column} from ${magang} where ${magang.studentProfileId} = ${studentProfiles.id} order by ${magang.createdAt} desc limit 1`})`

export const magangStartedOnSql: SQL<string | null> = latest(magang.startedOn)
export const magangEndedOnSql: SQL<string | null> = latest(magang.endedOn)
export const magangEndedAsSql: SQL<string | null> = latest(magang.endedAs)

// The day the student moved to the latest magang's current place; null for its first place
export const placeSinceSql: SQL<string | null> = sql<string | null>`(${sql`select ${magangPlaces.since} from ${magangPlaces} where ${magangPlaces.magangId} = (select ${magang.id} from ${magang} where ${magang.studentProfileId} = ${studentProfiles.id} order by ${magang.createdAt} desc limit 1) order by ${magangPlaces.since} desc nulls last limit 1`})`

// Only an In house or Training entry is in a list, so a Lulus or Naik program entry never shows. Literals are inline
// because a bound value would break a GROUP BY on it (as wisudaStatusSql).
export const magangStateSql: SQL<string | null> = sql<string | null>`case ${studentProfiles.status}
  when 'training' then 'sedang'
  when 'in_house' then case when ${latest(magang.endedAs)} = 'selesai' then 'menunggu_laporan' else 'belum' end end`
