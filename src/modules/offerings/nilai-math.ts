import { eq, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { classOfferings, enrollments } from './schema.ts'

export const COMPONENTS = ['kehadiran', 'tugas', 'sikap', 'praktik', 'ujian'] as const
export type Component = (typeof COMPONENTS)[number]

const cap = (c: Component) => c[0].toUpperCase() + c.slice(1)
export const scoreKey = (c: Component) => `score${cap(c)}` as 'scoreUjian'
export const score = (c: Component) => enrollments[scoreKey(c)]
export const weight = (c: Component) => classOfferings[`weight${cap(c)}` as 'weightUjian']

// Final nilai (spec D3) over enrollments joined to class_offerings: null while any component with weight > 0 is not entered,
// else the weighted mean rounded to 2 decimals (numeric round goes half away from zero)
export const finalScoreSql: SQL<string | null> = sql`case when ${sql.join(COMPONENTS.map((c) => sql`(${weight(c)} > 0 and ${score(c)} is null)`), sql` or `)} then null else round((${sql.join(COMPONENTS.map((c) => sql`coalesce(${score(c)}, 0) * ${weight(c)}`), sql` + `)}) / 100.0, 2) end`

// Lulus = final nilai above 0, never a fixed pass mark (D1, D15)
export const passedSql: SQL<boolean> = sql`(${finalScoreSql}) > 0`

// For tests and later callers: the final nilai and pass flag of one enrollment
export async function finalOf(enrollmentId: string): Promise<{ final: string | null; passed: boolean | null }> {
  const [row] = await db.select({ final: finalScoreSql, passed: passedSql }).from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(eq(enrollments.id, enrollmentId))
  return row
}
