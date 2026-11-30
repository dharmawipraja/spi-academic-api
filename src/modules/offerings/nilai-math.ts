import { eq, sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { termStartedSql, terms } from '../terms/schema.ts'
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

/**
 * For each profile id `roots` selects: the latest counted class row (left_reason null or 'status') of every course that
 * entry or an earlier one in its chain (previous_profile_id, followed back) took, latest by term (academic year, then
 * genap after ganjil), with its final nilai. A later entry's classes never count (D9, D10), nor a semester not started yet,
 * which takes no nilai (termStartedSql, D13; Lulus drops such rows). Columns: root, code, name, final, and for the
 * transkrip sks, semester and term_id.
 */
export const latestCourseNilai = (roots: SQL): SQL => sql`
  with recursive chain(root, id, depth) as (
    select r.id, r.id, 0 from (${roots}) r(id)
    union all
    select chain.root, p.previous_profile_id, chain.depth + 1 from chain join student_profiles p on p.id = chain.id where p.previous_profile_id is not null
  )
  select distinct on (chain.root, ${enrollments.courseId}) chain.root, c.code, c.name, ${finalScoreSql} as final,
    coalesce(${classOfferings.sks}, c.sks) as sks, ${classOfferings.semester} as semester, ${terms.id} as term_id
  from chain join ${enrollments} on ${enrollments.studentProfileId} = chain.id
  join ${classOfferings} on ${classOfferings.id} = ${enrollments.offeringId}
  join ${terms} on ${terms.id} = ${classOfferings.termId} join courses c on c.id = ${classOfferings.courseId}
  where (${enrollments.leftReason} is null or ${enrollments.leftReason} = 'status') and ${termStartedSql}
  order by chain.root, ${enrollments.courseId}, ${terms.academicYear} * 2 + (${terms.kind} = 'genap')::int desc, chain.depth, ${enrollments.createdAt} desc`

/**
 * What keeps Luluskan from this entry (D9): every mata kuliah it or an earlier entry in its chain took, in a semester
 * already started, whose latest counted final is missing (null) or 0, by course code
 */
export async function courseGaps(tx: DbOrTx, profileId: string): Promise<{ code: string; name: string; final: number | null }[]> {
  const rows = await tx.execute<{ code: string; name: string; final: string | null }>(sql`
    select code, name, final from (${latestCourseNilai(sql`select ${profileId}::uuid`)}) x where final is null or final <= 0 order by code`)
  return [...rows].map((r) => ({ code: r.code, name: r.name, final: r.final === null ? null : Number(r.final) }))
}

/** The same check per row of an outer query whose entry id is `profileId`: any mata kuliah counted for Luluskan with its final missing (null) or 0 */
export const courseFinalMissingSql = (profileId: SQL | SQLWrapper) => sql`exists (select 1 from (${latestCourseNilai(sql`select ${profileId}`)}) g where g.final is null)`
export const courseFinalFailedSql = (profileId: SQL | SQLWrapper) => sql`exists (select 1 from (${latestCourseNilai(sql`select ${profileId}`)}) g where g.final <= 0)`

// For tests and later callers: the final nilai and pass flag of one enrollment
export async function finalOf(enrollmentId: string): Promise<{ final: string | null; passed: boolean | null }> {
  const [row] = await db.select({ final: finalScoreSql, passed: passedSql }).from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(eq(enrollments.id, enrollmentId))
  return row
}
