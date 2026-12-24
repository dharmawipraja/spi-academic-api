import { eq, sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { courses } from '../courses/schema.ts'
import { priorCourseGrades, studentProfiles } from '../students/schema.ts'
import { termStartedSql, terms } from '../terms/schema.ts'
import { classOfferings, enrollments } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { capitalize } from '../../lib/text.ts'

// In the order staff enter nilai in (SPI, 2026-12-24), as academic-web's sheet
export const COMPONENTS = ['kehadiran', 'tugas', 'sikap', 'ujian', 'praktik'] as const
export type Component = (typeof COMPONENTS)[number]

export const scoreKey = (c: Component) => `score${capitalize(c)}` as 'scoreUjian'
export const score = (c: Component) => enrollments[scoreKey(c)]
export const weight = (c: Component) => classOfferings[`weight${capitalize(c)}` as 'weightUjian']

// Final nilai (spec D3) over enrollments joined to class_offerings: null while any component with weight > 0 is not entered,
// else the weighted mean rounded to 2 decimals (numeric round goes half away from zero)
// `finalScoreOf` takes the aliases of an enrollments and a class_offerings row, for a query that already has both tables
const weightedFinal = (s: (c: Component) => SQLWrapper, w: (c: Component) => SQLWrapper): SQL<string | null> => sql`case when ${sql.join(COMPONENTS.map((c) => sql`(${w(c)} > 0 and ${s(c)} is null)`), sql` or `)} then null else round((${sql.join(COMPONENTS.map((c) => sql`coalesce(${s(c)}, 0) * ${w(c)}`), sql` + `)}) / 100.0, 2) end`
export const finalScoreSql = weightedFinal(score, weight)
export const finalScoreOf = (e: string, o: string) => weightedFinal((c) => sql.raw(`${e}.score_${c}`), (c) => sql.raw(`${o}.weight_${c}`))

// Lulus = final nilai above 0, never a fixed pass mark (D1, D15)
const passedSql: SQL<boolean> = sql`(${finalScoreSql}) > 0`

// A row with no component entered at all (`noNilaiOf` takes an enrollments alias)
const noNilaiOver = (s: (c: Component) => SQLWrapper): SQL<boolean> => sql`(${sql.join(COMPONENTS.map((c) => sql`${s(c)} is null`), sql` and `)})`
const noNilaiSql = noNilaiOver(score)
export const noNilaiOf = (e: string) => noNilaiOver((c) => sql.raw(`${e}.score_${c}`))

/**
 * For each profile id `roots` selects: the latest counted class row (left_reason null or 'status') of every course that
 * entry or an earlier one in its chain (previous_profile_id, followed back) took, latest by term (academic year, then
 * genap after ganjil), with its final nilai. A later entry's classes never count (D9, D10), nor a semester not started yet,
 * which takes no nilai (termStartedSql, D13; Lulus drops such rows). A newer row with no nilai at all doesn't replace a
 * passed one (R6 timing, 2026-12-02: joined before the dosen finished the earlier semester's nilai, it is no retake); one
 * with any nilai, a 0 too, does. So the row read is the newest with any nilai when one of the rows passed, else the newest
 * (with no final on any row, bool_or is null: coalesced to false, or the newest row sorts last, SAK-26).
 * Columns: root, code, name, final, and for the transkrip sks, semester and term_id; enrollment_id, the row read (the nilai card's counts).
 */
/**
 * The class rows of each entry in a `chain` CTE, still named enrollments. The planner can't tell a chain holds one to three
 * entries, so a plain join hashed them against every class row: as a check per student (the Nilai filter, its count) that
 * read the whole table once per student. A lateral per entry reads its rows through the index on student_profile_id;
 * `offset 0` keeps the planner from flattening it back into that join (load test 2026-12-17: the Nilai count 40 ms to 6 ms).
 */
const chainEnrollments = sql`cross join lateral (select * from ${enrollments} e where e.student_profile_id = chain.id offset 0) ${enrollments}`

/** A class row that counts: not left for a move, by Keluarkan or by a cancelled class (one left for a status still counts; SAK-106), in a semester already started (D13) */
const countedRowSql = sql`(${enrollments.leftReason} is null or ${enrollments.leftReason} = 'status') and ${termStartedSql}`

export const latestCourseNilai = (roots: SQL): SQL => sql`
  with recursive chain(root, id, depth) as (
    select r.id, r.id, 0 from (${roots}) r(id)
    union all
    select chain.root, p.previous_profile_id, chain.depth + 1 from chain join student_profiles p on p.id = chain.id where p.previous_profile_id is not null
  )
  select distinct on (chain.root, ${enrollments.courseId}) chain.root, c.code, c.name, ${finalScoreSql} as final,
    coalesce(${classOfferings.sks}, c.sks) as sks, ${classOfferings.semester} as semester, ${terms.id} as term_id, ${enrollments.id} as enrollment_id
  from chain ${chainEnrollments}
  join ${classOfferings} on ${classOfferings.id} = ${enrollments.offeringId}
  join ${terms} on ${terms.id} = ${classOfferings.termId} join courses c on c.id = ${classOfferings.courseId}
  where ${countedRowSql}
  order by chain.root, ${enrollments.courseId}, ${noNilaiSql} and coalesce(bool_or((${finalScoreSql}) > 0) over (partition by chain.root, ${enrollments.courseId}), false),
    ${terms.academicYear} * 2 + (${terms.kind} = 'genap')::int desc, chain.depth, ${enrollments.createdAt} desc`

/**
 * What keeps Luluskan from this entry (D9), per root of `roots` (as latestCourseNilai's): every mata kuliah it or an
 * earlier entry in its chain took, in a semester already started, whose latest counted final is 0, or missing with no
 * nilai sebelum sistem of the chain for it (a passed one covers an attempt not graded yet; a 0 still fails, decision
 * 2026-12-12). Columns: latestCourseNilai's.
 */
export const courseGapsSql = (roots: SQL): SQL => sql`
  select g.* from (${latestCourseNilai(roots)}) g
  where g.final <= 0 or (g.final is null and not exists (select 1 from (${priorGradesSql(roots)}) p where p.root = g.root and p.code = g.code))`

/** The mata kuliah that keep Luluskan from this entry, by course code */
export async function courseGaps(tx: DbOrTx, profileId: string): Promise<{ code: string; name: string; final: number | null }[]> {
  const rows = await tx.execute<{ code: string; name: string; final: string | null }>(sql`
    select code, name, final from (${courseGapsSql(sql`select ${profileId}::uuid`)}) x order by code`)
  return [...rows].map((r) => ({ code: r.code, name: r.name, final: r.final === null ? null : Number(r.final) }))
}

// The entry ids as a one-column subquery, for the checks of many entries in one query
const idsSql = (profileIds: string[]) => sql`select unnest(array[${sql.join(profileIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])`

/** courseGaps of many entries in one query, by entry id: each list by course code, as courseGaps gives it */
export async function courseGapsOf(tx: DbOrTx, profileIds: string[]): Promise<Map<string, { code: string; name: string; final: number | null }[]>> {
  const out = new Map(profileIds.map((id) => [id, [] as { code: string; name: string; final: number | null }[]]))
  if (!profileIds.length) return out
  const rows = await tx.execute<{ root: string; code: string; name: string; final: string | null }>(sql`
    select root, code, name, final from (${courseGapsSql(idsSql(profileIds))}) x order by root, code`)
  for (const r of rows) out.get(r.root)?.push({ code: r.code, name: r.name, final: r.final === null ? null : Number(r.final) })
  return out
}

/** The same check per row of an outer query whose entry id is `profileId`: a mata kuliah Luluskan stops at, missing or 0 */
export const courseFinalMissingSql = (profileId: SQL | SQLWrapper) => sql`exists (select 1 from (${courseGapsSql(sql`select ${profileId}`)}) g where g.final is null)`
export const courseFinalFailedSql = (profileId: SQL | SQLWrapper) => sql`exists (select 1 from (${courseGapsSql(sql`select ${profileId}`)}) g where g.final <= 0)`

// Nilai sebelum sistem (students/prior-grades.ts imports them), here beside latestCourseNilai that Luluskan reads with it
/**
 * For each entry id `profileIds` selects (a one-column uuid subquery, like latestCourseNilai's `roots`): the nilai sebelum
 * sistem of that entry and of its earlier entries (previous_profile_id, followed back), one row per (entry, course), so a
 * course can come twice across one chain. Columns, which the transkrip (Task 6) relies on:
 * root (the asked entry id), id (the row), student_profile_id (the entry it is on), depth (int: 0 the asked entry, 1 the one
 * it continued from, and so on, as in latestCourseNilai; the lowest depth of a course is its latest entry's row), course_id,
 * code, name, name_indonesian, semester (int), sks (int), score (numeric, a string in JS).
 */
export const priorGradesSql = (profileIds: SQL): SQL => sql`
  with recursive chain(root, id, depth) as (
    select r.id, r.id, 0 from (${profileIds}) r(id)
    union all
    select chain.root, p.previous_profile_id, chain.depth + 1 from chain join ${studentProfiles} p on p.id = chain.id where p.previous_profile_id is not null
  )
  select chain.root, g.id, g.student_profile_id, chain.depth, g.course_id, c.code, c.name, c.name_indonesian, g.semester, g.sks, g.score
  from chain join ${priorCourseGrades} g on g.student_profile_id = chain.id join ${courses} c on c.id = g.course_id`

/**
 * Inside the chain's lateral over its counted class rows, with the kurikulum package `k` in scope: whether the chain
 * attended a later semester in a term that started before this semester's kurikulum was made. It was empty then, so
 * Buat kelas kuliah gave the chain nothing there, and filling it later doesn't make it owed (SAK-94, owner 2026-12-13).
 * An emptied package's row is deleted (curriculum savePackage), so a refilled semester is dated by its refill.
 */
const pastSql = sql`coalesce(bool_or(${classOfferings.semester} > k.semester and ${terms.startedAt} < k.created_at), false)`

/**
 * The kurikulum semesters the entry `profileId` has had no kelas kuliah in (spec 2026-12-01 "Luluskan"): the semesters of
 * its own jurusan + level's kurikulum with at least one mata kuliah, from semester 1, minus the semesters its chain
 * attended: any class row it didn't leave for a move (left_reason null or 'status'), in a semester already started, not
 * only the attempt that counts for a mata kuliah's nilai (decision 2026-12-12). A chain from before the system (its first
 * entry came from a program elsewhere, or its intake began before the first semester run here: Reguler in the Ganjil of
 * its year, Non-reguler in the Genap; or no semester has run yet) counts only from the lowest semester it attended, and
 * not at all with none (owner ruling R2, revised 2026-12-02). A semester the chain's nilai
 * sebelum sistem cover counts as done too, though they don't set where the count starts (owner, 2026-12-08). Run means started_at, set by
 * Mulai only: a term closed by a later Mulai without running is not one. The Excel import is no sign, as new intakes come
 * in by it too. One column, semester; usable inside an outer query against its entry column.
 */
const missingSemestersSql = (profileId: SQL | SQLWrapper) => sql`
  select k.semester from ${curriculumPackages} k join ${studentProfiles} sp on sp.jurusan_id = k.jurusan_id and sp.level = k.level
  cross join lateral (with recursive chain(id) as (
      select ${profileId}::uuid union all select p.previous_profile_id from chain join ${studentProfiles} p on p.id = chain.id where p.previous_profile_id is not null)
    select min(${classOfferings.semester}) as first, coalesce(array_agg(${classOfferings.semester}), '{}') as taken,
      ${pastSql} as past
    from chain ${chainEnrollments} join ${classOfferings} on ${classOfferings.id} = ${enrollments.offeringId}
    join ${terms} on ${terms.id} = ${classOfferings.termId}
    where ${countedRowSql}) t
  cross join lateral (select coalesce(array_agg(p.semester), '{}') as covered from (${priorGradesSql(sql`select ${profileId}`)}) p) prior
  cross join lateral (with recursive up(id, prev) as (
      select r.id, r.previous_profile_id from ${studentProfiles} r where r.id = ${profileId}
      union all select r.id, r.previous_profile_id from ${studentProfiles} r join up on r.id = up.prev)
    select r.came_from_level is not null
      or coalesce(r.intake_year * 2 + (r.intake_wave = 'non_reguler')::int
        < (select min(${terms.academicYear} * 2 + (${terms.kind} = 'genap')::int) from ${terms} where ${terms.startedAt} is not null), true) as before
    from up join ${studentProfiles} r on r.id = up.id where up.prev is null) root
  where sp.id = ${profileId} and k.semester >= case when root.before then t.first else 1 end and k.semester <> all(t.taken || prior.covered) and not t.past
  and exists (select 1 from ${curriculumPackageCourses} pc where pc.package_id = k.id)`

/**
 * The transkrip's mata kuliah never taken here (SAK-70, owner 2026-12-13): each course of the entry's own jurusan + level
 * kurikulum in a semester its chain attended no class in (a counted class row, as missingSemestersSql reads it), that the
 * chain has no counted class row of and no nilai sebelum sistem for. From semester 1 for every chain: one from before the
 * system or from a program elsewhere too, unlike Luluskan's ruling R2, since the transkrip lists the whole program and
 * nilai sebelum sistem fill those semesters. Columns: course_id, semester.
 */
export const kurikulumNotTakenSql = (profileId: SQL | SQLWrapper) => sql`
  select pc.course_id, k.semester from ${curriculumPackages} k join ${curriculumPackageCourses} pc on pc.package_id = k.id
  join ${studentProfiles} sp on sp.jurusan_id = k.jurusan_id and sp.level = k.level
  cross join lateral (with recursive chain(id) as (
      select ${profileId}::uuid union all select p.previous_profile_id from chain join ${studentProfiles} p on p.id = chain.id where p.previous_profile_id is not null)
    select coalesce(array_agg(${classOfferings.semester}), '{}') as taken, coalesce(array_agg(${enrollments.courseId}), '{}') as took,
      ${pastSql} as past
    from chain ${chainEnrollments} join ${classOfferings} on ${classOfferings.id} = ${enrollments.offeringId}
    join ${terms} on ${terms.id} = ${classOfferings.termId}
    where ${countedRowSql}) t
  where sp.id = ${profileId} and k.semester <> all(t.taken) and pc.course_id <> all(t.took) and not t.past
  and not exists (select 1 from (${priorGradesSql(sql`select ${profileId}::uuid`)}) p where p.course_id = pc.course_id)`

/** The check per row of an outer query whose entry id is `profileId`: a kurikulum semester Luluskan would stop at */
export const kurikulumMissingSql = (profileId: SQL | SQLWrapper) => sql`exists (${missingSemestersSql(profileId)})`

/** What keeps Luluskan from this entry for its kurikulum: the semesters with no kelas kuliah, in order */
export async function missingKurikulumSemesters(tx: DbOrTx, profileId: string): Promise<number[]> {
  const rows = await tx.execute<{ semester: number }>(sql`select semester from (${missingSemestersSql(sql`${profileId}::uuid`)}) x order by semester`)
  return [...rows].map((r) => r.semester)
}

/** missingKurikulumSemesters of many entries in one query, by entry id: each list in semester order */
export async function missingKurikulumSemestersOf(tx: DbOrTx, profileIds: string[]): Promise<Map<string, number[]>> {
  const out = new Map(profileIds.map((id) => [id, [] as number[]]))
  if (!profileIds.length) return out
  // asked_entry: an alias missingSemestersSql doesn't use inside (its own r, p, k, sp would capture the outer id)
  const rows = await tx.execute<{ id: string; semester: number }>(sql`
    select asked_entry.id, m.semester from (${idsSql(profileIds)}) asked_entry(id)
    cross join lateral (${missingSemestersSql(sql`asked_entry.id`)}) m order by asked_entry.id, m.semester`)
  for (const r of rows) out.get(r.id)?.push(r.semester)
  return out
}

// For tests and later callers: the final nilai and pass flag of one enrollment
export async function finalOf(enrollmentId: string): Promise<{ final: string | null; passed: boolean | null }> {
  return firstRow(await db.select({ final: finalScoreSql, passed: passedSql }).from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(eq(enrollments.id, enrollmentId)), 'enrollment')
}
