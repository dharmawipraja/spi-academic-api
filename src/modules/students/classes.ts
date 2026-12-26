import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'
import type { DbOrTx } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { COMPONENTS, finalScoreOf, noNilaiOf, score } from '../offerings/nilai-math.ts'
import { termRankSql, termStartedSql, terms } from '../terms/schema.ts'
import { cohortMemberships, currentPeriods, priorCourseGrades, statusPeriods, studentProfiles } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import type { Level } from '../../types.ts'
import { LEVELS, intakeRank, nextKuliah, termRank } from '../../types.ts'

// How a student's classes follow them. Rows are never deleted while a term runs: a row that leaves is marked (enrollment_left),
// so a re-run, a rejoin and Phase 5 attendance can tell what happened. Earlier terms are history and are never touched. A
// later term hasn't started, so its rows simply go. With no active term nobody knows which terms are still to come, and
// nothing moves, except that Lulus drops its rows in every semester never started (followStatus).

// Only rows that can never hold nilai are deleted: in a term not started, with no score
export const deletable = and(
  inArray(enrollments.termId, sql`(select ${terms.id} from ${terms} where not ${termStartedSql})`),
  isNull(enrollments.scoreKehadiran), isNull(enrollments.scoreTugas), isNull(enrollments.scoreSikap), isNull(enrollments.scorePraktik), isNull(enrollments.scoreUjian),
)

/** A row the student still counts in: in the class, or left In house mid-term and kept on its list, marked */
export const heldRow = or(isNull(enrollments.leftReason), eq(enrollments.leftReason, 'status'))
// The same for `enrollments` under another name in raw SQL, and for a row already read
export const heldRowOf = (e: string) => sql.raw(`(${e}.left_reason is null or ${e}.left_reason = 'status')`)
export const isHeld = (r: { leftReason: string | null }): boolean => r.leftReason === null || r.leftReason === 'status'

/** An earlier program's row that keeps the later program out of its class: held (the seat), or taken out by hand, which Tambah mahasiswa brings back (enrollStudent) */
export const seatRow = or(heldRow, eq(enrollments.leftReason, 'removed'))

/**
 * The entries `profileId` continued from (previous_profile_id, followed back), not itself, as a subquery. Their rows held
 * this term (marked `status` by Naik program) stay on their sheets and count for the later entry (latestCourseNilai), so a
 * class one of them holds is one the later entry already sits in; a class of the same course in another kelas it takes with
 * a row of its own (2026-12-02). The inner profile is aliased, as in inOwnKurikulum.
 */
export const earlierEntries = (profileId: SQLWrapper | string) => sql`(with recursive chain(id) as (
  select p.previous_profile_id from ${studentProfiles} p where p.id = ${profileId} and p.previous_profile_id is not null
  union all select p.previous_profile_id from ${studentProfiles} p join chain on p.id = chain.id where p.previous_profile_id is not null)
  select id from chain)`

/** The rows of `enrollments` an earlier program of the student holds, one of which may be their seat in its class */
export const earlierRow = (profileId: SQLWrapper | string) => inArray(enrollments.studentProfileId, earlierEntries(profileId))
// Rows in the classes of a kelas
const inClassesOf = (tx: DbOrTx, kelas: string) => inArray(enrollments.offeringId, tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, kelas)))

/**
 * Tambah mahasiswa may add the course for the entry `profileId`: it is in a kurikulum of the entry's programs (this entry or
 * an earlier one, its own jurusan and level, any semester), or the chain already held it (a retake). enrollStudent refuses
 * the rest with COURSE_NOT_IN_KURIKULUM; the add dialog's list leaves them out (filter.ts notInOffering).
 */
export const courseFitsChain = (profileId: SQLWrapper | string, courseId: SQLWrapper | string) => {
  const chain = sql`(x.id = ${profileId} or x.id in ${earlierEntries(profileId)})`
  return sql`(exists (select 1 from ${studentProfiles} x
      join ${curriculumPackages} k on k.jurusan_id = x.jurusan_id and k.level = x.level
      join ${curriculumPackageCourses} pc on pc.package_id = k.id where ${chain} and pc.course_id = ${courseId})
    or exists (select 1 from ${enrollments} e join ${studentProfiles} x on x.id = e.student_profile_id
      where ${chain} and e.course_id = ${courseId} and ${heldRowOf('e')}))`
}

// The day a row of `enrollments` in the outer query is judged on: once its term is closed, the term's ends_on, or the day
// of Tutup when that came first, so a later program's kelas move, magang or Lulus after that leaves the closed class as
// it was (audit 2026-12-09); null while open
const asOf = sql`(select case when t.closed_at is not null then least(t.ends_on, (t.closed_at at time zone 'Asia/Makassar')::date) end
  from ${terms} t where t.id = ${enrollments}.term_id)`
const witaDay = (col: string) => sql.raw(`(${col} at time zone 'Asia/Makassar')::date`)
// Join condition: `nm` is the later entry `n`'s kelas membership on that day, or its open one while the term is open
const memberThen = sql`nm.student_profile_id = n.id and (case when ${asOf} is null then nm.ended_at is null
  else ${witaDay('nm.started_at')} <= ${asOf} and (nm.ended_at is null or ${witaDay('nm.ended_at')} > ${asOf}) end)`
// `n`'s status on that day (its last period begun by then), or today while the term is open
const statusThen = sql`(case when ${asOf} is null then (select cp.status from ${currentPeriods} cp where cp.student_profile_id = n.id)
  else (select sp.status from ${statusPeriods} sp where sp.student_profile_id = n.id and coalesce(sp.started_on, '2000-01-01') <= ${asOf}
    order by sp.seq desc limit 1) end)`

// For a row of `enrollments` in the outer query and a later entry `n` with its kelas membership `nm` (memberThen): the row is marked
// `status`, of an entry `n` continued from, in a class of `n`'s kelas, and `n` holds no row of its own for the course that term.
// Column names written out with the table: a one-table select renders drizzle's columns bare, which the inner tables make ambiguous
const seatOf = sql`${enrollments}.left_reason = 'status'
  and n.student_id = (select ep.student_id from ${studentProfiles} ep where ep.id = ${enrollments}.student_profile_id)
  and nm.cohort_id = (select eo.cohort_id from ${classOfferings} eo where eo.id = ${enrollments}.offering_id)
  and ${enrollments}.student_profile_id in ${earlierEntries(sql`n.id`)}
  -- A semester that was over before the later program began is history: the row is no seat there
  and coalesce((select t.ends_on from ${terms} t where t.id = ${enrollments}.term_id) >= (n.created_at at time zone 'Asia/Makassar')::date, true)
  and not exists (select 1 from ${enrollments} nx where nx.student_profile_id = n.id and nx.term_id = ${enrollments}.term_id
    and nx.course_id = ${enrollments}.course_id and ${heldRowOf('nx')})`

/**
 * For a row of `enrollments` in the outer query: the level of the later program it now counts for, else null. That is a
 * row marked `status` whose student has a later program, In house and in the class's kelas, holding no row of its own for
 * the course that term: the student still sits in the class on this row, so absensi lists them on it (2026-12-02). In a
 * closed term, In house and the kelas are as of its ends_on (asOf).
 */
export const continuedAsSql = sql<Level | null>`(select n.level from ${studentProfiles} n
  join ${cohortMemberships} nm on ${memberThen}
  where ${statusThen} = 'in_house' and ${seatOf} limit 1)`

/**
 * For a row of `enrollments` in the outer query: the student is still in the class. They never left, or the row now counts
 * for their later program (continuedAsSql). heldRow is wider: it keeps a row marked `status` whose student is away.
 */
export const stillInSql = sql<boolean>`(${enrollments.leftAt} is null or ${continuedAsSql} is not null)`

/**
 * For a row of `enrollments` in the outer query marked `status`: the current status of the student's newest program, when
 * that is a later program than the row's (so a continued seat whose later program went on Cuti says Cuti, not Naik program); else null.
 * In a closed term: the newest program begun by its ends_on, and its status then (asOf).
 */
export const laterStatusSql = sql<StudentStatus | null>`(select ${statusThen} from ${studentProfiles} n
  where ${enrollments}.left_reason = 'status'
    and n.student_id = (select ep.student_id from ${studentProfiles} ep where ep.id = ${enrollments}.student_profile_id)
    and ${enrollments}.student_profile_id in ${earlierEntries(sql`n.id`)}
    and (${asOf} is null or ${witaDay('n.created_at')} <= ${asOf})
    and not exists (select 1 from ${studentProfiles} x where x.previous_profile_id = n.id and (${asOf} is null or ${witaDay('x.created_at')} <= ${asOf})) limit 1)`

/**
 * The days the student sat in the class on such a row: each In house period of the later program it counts for, as
 * [started_on, next period's started_on or null], else null. A later Cuti of that program keeps the days before it, and
 * the earlier program's own time away before the Lanjut is not among them (meetings.ts listedOn).
 */
export const continuedSpansSql = sql<[string, string | null][] | null>`(select json_agg(json_build_array(p.started_on, q.started_on) order by p.seq) from ${studentProfiles} n
  join ${cohortMemberships} nm on ${memberThen}
  join ${statusPeriods} p on p.student_profile_id = n.id and p.status = 'in_house'
  left join ${statusPeriods} q on q.student_profile_id = n.id and q.seq = p.seq + 1
  where ${seatOf})`

/**
 * The class (`class_offerings` in the outer query) is in the kurikulum of the student's own program for the class's semester.
 * A kelas mixes programs (SPI, 2026-11-27), so its classes are the courses of all of them and each student sits only in
 * their own. The inner profile is aliased, so a `student_profiles` column passed in still names the outer row.
 */
export const inOwnKurikulum = (profileId: SQLWrapper | string) => sql`exists (select 1 from ${studentProfiles} sp
  join ${curriculumPackages} p on p.jurusan_id = sp.jurusan_id and p.level = sp.level
  join ${curriculumPackageCourses} pc on pc.package_id = p.id
  where sp.id = ${profileId} and p.semester = ${classOfferings.semester} and pc.course_id = ${classOfferings.courseId})`

/**
 * The entry `profileId` or an earlier one of its chain passed the course before the term: its latest counted final in a
 * started term ranked before `termId` is above 0, or, while that row has no final (or there is none), a nilai sebelum sistem
 * of the chain (the import takes none of 0) (decision 2026-12-12, as on the transkrip and for Luluskan; a final of 0 wins). Buat kelas kuliah and
 * a kelas join leave such a course out; a retake is a hand add (owner, 2026-12-02). A row with no nilai at all is
 * no attempt (latestCourseNilai). Same-term rows are the seat rule's (earlierEntries).
 */
export const passedBefore = (profileId: SQLWrapper | string, courseId: SQLWrapper, termId: SQLWrapper) => sql`coalesce((select ${finalScoreOf('pe', 'po')} > 0
  ${rowsBefore(profileId, courseId, termId)} and not ${noNilaiOf('pe')}
  order by ${termRankSql('pt')} desc, pe.created_at desc limit 1), ${priorOf(profileId, courseId)})`

/**
 * The chain has a row of the course in a started term before `termId`, whatever its nilai, or a nilai sebelum sistem of it:
 * a course already passed is not joined again, so it may have been skipped (invariants.ts).
 */
export const takenBefore = (profileId: SQLWrapper | string, courseId: SQLWrapper, termId: SQLWrapper) => sql`(exists (select 1 ${rowsBefore(profileId, courseId, termId)}) or ${priorOf(profileId, courseId)})`

const priorOf = (profileId: SQLWrapper | string, courseId: SQLWrapper) => sql`exists (select 1 from ${priorCourseGrades} pg
  where (pg.student_profile_id = ${profileId} or pg.student_profile_id in ${earlierEntries(profileId)}) and pg.course_id = ${courseId})`

const rowsBefore = (profileId: SQLWrapper | string, courseId: SQLWrapper, termId: SQLWrapper) => sql`from ${enrollments} pe join ${classOfferings} po on po.id = pe.offering_id join ${terms} pt on pt.id = po.term_id
  where (pe.student_profile_id = ${profileId} or pe.student_profile_id in ${earlierEntries(profileId)}) and po.course_id = ${courseId}
  and ${heldRowOf('pe')} and (pt.started_at is not null or pt.is_active or pt.closed_at is not null)
  and ${termRankSql('pt')} < (select ${termRankSql('ct')} from ${terms} ct where ct.id = ${termId})`

/**
 * The programs each kelas teaches: those of its members In house or on magang, who come back to its classes (SPI,
 * 2026-11-27: a kelas mixes programs). A program with members only on Cuti gets no classes (the owner, 2026-11-27): Siapkan
 * semester names it, and a run after one comes back adds them. Lulus and Keluar members don't count, so once the D1
 * students are gone a kelas goes on with the longer programs only.
 */
const TAUGHT: StudentStatus[] = ['in_house', 'training']
export async function kelasPrograms(tx: Pick<DbOrTx, 'selectDistinct'>, ids: string[], statuses = TAUGHT): Promise<Map<string, Level[]>> {
  const rows = ids.length
    ? await tx.selectDistinct({ cohortId: cohortMemberships.cohortId, level: studentProfiles.level })
      .from(cohortMemberships)
      .innerJoin(studentProfiles, eq(studentProfiles.id, cohortMemberships.studentProfileId))
      .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, cohortMemberships.studentProfileId))
      .where(and(inArray(cohortMemberships.cohortId, ids), isNull(cohortMemberships.endedAt), inArray(currentPeriods.status, statuses)))
    : []
  const out = new Map<string, Level[]>()
  for (const r of rows) out.set(r.cohortId, [...(out.get(r.cohortId) ?? []), r.level].sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)))
  return out
}

/**
 * How many courses of an In house student's own kurikulum their kelas has no class for this term. A kelas mixes programs,
 * so a student whose program joined it after the run (Lanjut program, a program fix, back from Cuti, a new student) needs
 * it run again. Before any run this term, the courses of the semester Siapkan semester's plan proposes for the kelas
 * (nextKuliah over its latest earlier classes, else its starting semester), so a kelas in its D1 magang term still says so
 * for a student who continued to D2. 0 with no active open term or kelas, and in a semester with no kuliah for them. A
 * cancelled class counts as made: a run never makes it again.
 */
export async function missingOwnClasses(tx: DbOrTx, profileId: string): Promise<number> {
  const [k] = await tx.execute<{ cohort_id: string; jurusan_id: string; level: Level; term_id: string; academic_year: number; kind: string; current_semester: number; intake_year: number; intake_wave: string; made: boolean }>(sql`
    select m.cohort_id, sp.jurusan_id, sp.level, t.id as term_id, t.academic_year, t.kind, c.current_semester, c.intake_year, c.intake_wave,
      exists (select 1 from ${classOfferings} o where o.cohort_id = m.cohort_id and o.term_id = t.id) as made
    from ${cohortMemberships} m
    join ${studentProfiles} sp on sp.id = m.student_profile_id
    join ${currentPeriods} cp on cp.student_profile_id = sp.id and cp.status = 'in_house'
    join ${cohorts} c on c.id = m.cohort_id
    join ${terms} t on t.is_active and t.closed_at is null
    where m.student_profile_id = ${profileId} and m.ended_at is null`)
  // A kelas whose intake begins after the active term gets no classes there (SAK-96)
  if (!k || intakeRank({ intakeYear: k.intake_year, intakeWave: k.intake_wave }) > termRank({ academicYear: k.academic_year, kind: k.kind })) return 0
  if (k.made) {
    const [row] = await tx.execute<{ n: number }>(sql`select count(distinct pc.course_id)::int as n
      from (select distinct o.semester from ${classOfferings} o where o.cohort_id = ${k.cohort_id} and o.term_id = ${k.term_id}) ks
      join ${curriculumPackages} p on p.jurusan_id = ${k.jurusan_id} and p.level = ${k.level} and p.semester = ks.semester
      join ${curriculumPackageCourses} pc on pc.package_id = p.id
      where not exists (select 1 from ${classOfferings} o where o.cohort_id = ${k.cohort_id} and o.term_id = ${k.term_id} and o.course_id = pc.course_id)`)
    return row?.n ?? 0
  }
  const rank = termRank({ academicYear: k.academic_year, kind: k.kind })
  const [last] = await tx.select({ semester: classOfferings.semester, academicYear: terms.academicYear, kind: terms.kind }).from(classOfferings)
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(and(eq(classOfferings.cohortId, k.cohort_id), sql`${termRankSql('terms')} < ${rank}`))
    .orderBy(desc(termRankSql('terms'))).limit(1)
  // The student is In house, so the kelas has one (the plan's inHouse count)
  const semester = last ? nextKuliah({ rank: termRank(last), semester: last.semester }, rank, (await kelasPrograms(tx, [k.cohort_id])).get(k.cohort_id) ?? [], 1) : k.current_semester
  const [row] = await tx.execute<{ n: number }>(sql`select count(distinct pc.course_id)::int as n from ${curriculumPackages} p
    join ${curriculumPackageCourses} pc on pc.package_id = p.id
    where p.jurusan_id = ${k.jurusan_id} and p.level = ${k.level} and p.semester = ${semester}`)
  return row?.n ?? 0
}

// `active` is null while the running term is closed (Tutup semester): its rows are frozen, only `later` terms still move
async function openTerms(tx: DbOrTx): Promise<{ active: string | null; anchor: string; later: string[] } | null> {
  await classRowsShared(tx)
  const all = await tx.select().from(terms)
  const active = all.find((t) => t.isActive)
  return active ? { active: active.closedAt ? null : active.id, anchor: active.id, later: all.filter((t) => termRank(t) > termRank(active)).map((t) => t.id) } : null
}

// When a status took the student out of In house, as left_at (meetings.ts listedOn reads its WITA day): the period's Sejak
// at WITA midnight, as staff may backdate it, but not after now, nor before a row listed from its own day was made
export const leftOn = (day: SQLWrapper) => sql`least(now(), (select case when ${enrollments.source} = 'generated' then d else greatest(${enrollments.createdAt}, d) end
  from (select coalesce((${day})::timestamp at time zone 'Asia/Makassar', now()) as d) x))`

/** The day a row's student left In house: the Sejak of the first period after their last In house one (a Cuti then Keluar left on the Cuti's day) */
export const leftInHouseOn = sql`(select min(p.started_on) from ${statusPeriods} p where p.student_profile_id = ${enrollments.studentProfileId}
  and p.seq > coalesce((select max(q.seq) from ${statusPeriods} q where q.student_profile_id = ${enrollments.studentProfileId} and q.status = 'in_house'), -1))`

/**
 * Perbaiki moved the day of period `seq`: when that period took the entry out of In house and it hasn't been back since,
 * the rows it marked in the running term (leaveClasses) take the new day too
 */
export async function moveLeftDay(tx: DbOrTx, profileId: string, seq: number, startedOn: string): Promise<void> {
  const periods = await tx.select({ seq: statusPeriods.seq, status: statusPeriods.status }).from(statusPeriods).where(eq(statusPeriods.studentProfileId, profileId))
  if (periods.find((p) => p.seq === seq - 1)?.status !== 'in_house' || periods.some((p) => p.seq >= seq && p.status === 'in_house')) return
  const t = await openTerms(tx)
  if (!t?.active) return
  await tx.update(enrollments).set({ leftAt: leftOn(sql`${startedOn}::date`) })
    .where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.leftReason, 'status'), eq(enrollments.termId, t.active)))
}

/**
 * The student leaves their classes (only `kelas`'s, when given): this term's rows still in stay on the list marked `reason`,
 * later terms' go (for `moved` also those already marked `status`). This term's rows marked `status` stay so
 * (decided 2026-11-29): left mid-term, they stay on their sheet, gradeable and counted for Luluskan; a return to In
 * house moves them on then (followStatus). Returns the classes left.
 */
export async function leaveClasses(tx: DbOrTx, profileId: string, reason: 'status' | 'moved', kelas?: string): Promise<string[]> {
  const t = await openTerms(tx)
  if (!t) return []
  const mine = and(
    eq(enrollments.studentProfileId, profileId),
    kelas ? inClassesOf(tx, kelas) : undefined,
  )
  // A status leaves from the day of the period it just began (the current one)
  const leftAt = reason === 'status' ? leftOn(sql`(select p.started_on from ${statusPeriods} p where p.student_profile_id = ${profileId} and p.current)`) : sql`now()`
  const marked = t.active ? await tx.update(enrollments).set({ leftAt, leftReason: reason }).where(and(mine, isNull(enrollments.leftReason), eq(enrollments.termId, t.active))).returning({ offeringId: enrollments.offeringId }) : []
  const gone = t.later.length ? await tx.delete(enrollments).where(and(mine, reason === 'status' ? isNull(enrollments.leftReason) : heldRow, inArray(enrollments.termId, t.later), deletable)).returning({ offeringId: enrollments.offeringId }) : []
  return [...marked, ...gone].map((r) => r.offeringId)
}

/**
 * The student joins their kelas's classes in this term and later ones, those of their own program's kurikulum and not
 * passed before (passedBefore). A row that left with the kelas or with a status comes back; one taken out by hand or of a cancelled class stays out; a course they already hold that term, or a class an
 * earlier entry of theirs holds (its row is their seat, continuedAsSql), is skipped. `only` limits it to one class (Pulihkan).
 * Returns the classes they are in again or anew.
 */
export async function joinClasses(tx: DbOrTx, profileId: string, kelas: string, only?: string): Promise<string[]> {
  const t = await openTerms(tx)
  if (!t) return []
  const termIds = t.active ? [t.active, ...t.later] : t.later
  // Share-locked: a Batalkan running now either lands first and leaves the class out, or waits for this join and marks its row
  const classes = await tx.select({ id: classOfferings.id, termId: classOfferings.termId, courseId: classOfferings.courseId }).from(classOfferings)
    .where(and(eq(classOfferings.cohortId, kelas), only ? eq(classOfferings.id, only) : undefined, inArray(classOfferings.termId, termIds), isNull(classOfferings.cancelledAt), inOwnKurikulum(profileId),
      sql`not ${passedBefore(profileId, classOfferings.courseId, classOfferings.termId)}`)).orderBy(asc(classOfferings.id)).for('share')
  if (!classes.length) return []
  const rows = await tx.select({ id: enrollments.id, offeringId: enrollments.offeringId, termId: enrollments.termId, courseId: enrollments.courseId, leftReason: enrollments.leftReason })
    .from(enrollments).where(and(eq(enrollments.studentProfileId, profileId), inArray(enrollments.termId, termIds)))
  const seats = new Set((await tx.select({ offeringId: enrollments.offeringId }).from(enrollments)
    .where(and(earlierRow(profileId), inArray(enrollments.termId, termIds), seatRow))).map((r) => r.offeringId))
  const held = new Set(rows.filter(isHeld).map((r) => `${r.termId}:${r.courseId}`))
  const revive: string[] = []
  const reviveClasses: string[] = []
  const add: { studentProfileId: string; offeringId: string; source: 'kelas' }[] = []
  for (const c of classes) {
    const key = `${c.termId}:${c.courseId}`
    const own = rows.find((r) => r.offeringId === c.id)
    if (own && own.leftReason === null) continue
    if (own && own.leftReason !== 'status' && own.leftReason !== 'moved') continue
    if (seats.has(c.id) && own?.leftReason !== 'status') continue
    // A course held in another class that term (a retake by hand) stays there
    if (held.has(key) && !(own?.leftReason === 'status')) continue
    held.add(key)
    if (own) {
      revive.push(own.id)
      reviveClasses.push(c.id)
    } else add.push({ studentProfileId: profileId, offeringId: c.id, source: 'kelas' })
  }
  if (revive.length) await tx.update(enrollments).set({ leftAt: null, leftReason: null }).where(inArray(enrollments.id, revive))
  if (add.length) await tx.insert(enrollments).values(add)
  return [...reviveClasses, ...add.map((a) => a.offeringId)]
}

type Scores = { kehadiran: number | null; tugas: number | null; sikap: number | null; praktik: number | null; ujian: number | null }
// A student's rows of one side of a move: their own by the class's id, and by the row's own id the ones of an earlier program
// they sat on (seatsIn), whose class id would not say whose row it is
type ScoreRows = { classes: string[]; seats?: string[] }
export type ScoreMove = { fromEnrollmentId: string; toEnrollmentId: string; before: Scores; after: Scores }
/** A row with nilai that left its class with a kelas move, of a course the student now holds no row of */
export type ScoreLeft = { enrollmentId: string; courseId: string; code: string; name: string }

/**
 * Scores entered so far follow a kelas move: for each course of the active term, the row left (`moved`) is the truth,
 * so if it has any score its five scores and scored_by/at overwrite the row joined. Only the target rows are updated: no new
 * locks. Returns each copy with the target's scores before and after, for the audit row.
 */
export async function copyScores(tx: DbOrTx, profileId: string, term: string, { left, joined }: { left: ScoreRows; joined: ScoreRows }): Promise<ScoreMove[]> {
  const moves: ScoreMove[] = []
  const none = (r: ScoreRows) => !r.classes.length && !r.seats?.length
  if (none(left) || none(joined)) return moves
  const seatIds = [...(left.seats ?? []), ...(joined.seats ?? [])]
  const rows = await tx.select().from(enrollments).where(and(eq(enrollments.termId, term), or(
    and(eq(enrollments.studentProfileId, profileId), inArray(enrollments.offeringId, [...left.classes, ...joined.classes])),
    seatIds.length ? inArray(enrollments.id, seatIds) : undefined)))
  const n = (v: string | null) => (v === null ? null : Number(v))
  const scores = (r: (typeof rows)[number]): Scores => ({ kehadiran: n(r.scoreKehadiran), tugas: n(r.scoreTugas), sikap: n(r.scoreSikap), praktik: n(r.scorePraktik), ujian: n(r.scoreUjian) })
  const isOf = (side: ScoreRows, r: (typeof rows)[number]) => !!side.seats?.includes(r.id) || (r.studentProfileId === profileId && side.classes.includes(r.offeringId))
  const srcs = rows.filter((r) => isOf(left, r) && r.leftReason === 'moved' && Object.values(scores(r)).some((v) => v !== null))
  // Several rows of one course left this term (a status row and one left earlier): the one left last is the truth
  const leftAt = (r: (typeof rows)[number]) => r.leftAt?.getTime() ?? 0
  for (const src of srcs.filter((r) => !srcs.some((o) => o.courseId === r.courseId && leftAt(o) > leftAt(r)))) {
    // A seat joined keeps its mark; a row of the student's own is joined once it is unmarked
    const dst = rows.find((r) => r.courseId === src.courseId && isOf(joined, r) && (r.leftReason === null || !!joined.seats?.includes(r.id)))
    if (!dst) continue
    await tx.update(enrollments).set({ scoreKehadiran: src.scoreKehadiran, scoreTugas: src.scoreTugas, scoreSikap: src.scoreSikap, scorePraktik: src.scorePraktik, scoreUjian: src.scoreUjian, scoredById: src.scoredById, scoredAt: src.scoredAt }).where(eq(enrollments.id, dst.id))
    moves.push({ fromEnrollmentId: src.id, toEnrollmentId: dst.id, before: scores(dst), after: scores(src) })
  }
  return moves
}

const hasScore = or(...COMPONENTS.map((c) => isNotNull(score(c))))
// A row of `enrollments` whose course the student holds no row of that term, neither their own nor one of `seats` (rows of an earlier program they sit on)
const notHeld = (profileId: string, seats: string[]) => sql`not exists (select 1 from ${enrollments} own
  where own.term_id = ${enrollments}.term_id and own.course_id = ${enrollments}.course_id
    and ((own.student_profile_id = ${profileId} and ${heldRowOf('own')})${seats.length ? sql` or own.id in ${seats}` : sql``}))`

/**
 * Per course (or only `courseId`), the class of the term's moved row that left last: the row whose scores a new row of the
 * course takes (copyScores), none when it was emptied, so an older row's don't come back. `unheld`, the seats the student
 * has now: only of courses with no row held (notHeld), as a row held is the truth
 */
export async function lastLeftClasses(tx: DbOrTx, profileId: string, termId: string, { courseId, unheld }: { courseId?: string; unheld?: string[] } = {}): Promise<string[]> {
  return (await tx.selectDistinctOn([enrollments.courseId], { offeringId: enrollments.offeringId }).from(enrollments)
    .where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.termId, termId), courseId ? eq(enrollments.courseId, courseId) : undefined, eq(enrollments.leftReason, 'moved'), unheld && notHeld(profileId, unheld)))
    .orderBy(enrollments.courseId, desc(enrollments.leftAt))).map((r) => r.offeringId)
}

/** New rows take the nilai their students left in another class of the course this term, as with a kelas move; one query when nobody left any */
export async function carryLeftScores(tx: DbOrTx, termId: string, rows: { profileId: string; offeringId: string }[]): Promise<ScoreMove[]> {
  if (!rows.length) return []
  const movers = await tx.selectDistinct({ id: enrollments.studentProfileId }).from(enrollments)
    .where(and(eq(enrollments.termId, termId), inArray(enrollments.studentProfileId, [...new Set(rows.map((r) => r.profileId))]), eq(enrollments.leftReason, 'moved'), hasScore))
  const moves: ScoreMove[] = []
  for (const { id } of movers) {
    const left = await lastLeftClasses(tx, id, termId)
    moves.push(...(await copyScores(tx, id, termId, { left: { classes: left }, joined: { classes: rows.filter((r) => r.profileId === id).map((r) => r.offeringId) } })))
  }
  return moves
}

/**
 * Of the rows that just left `classes` this term, those with nilai and no row of their course to carry it to, theirs or one
 * of `seats` in the new kelas. Off the student's Nilai card and the class's sheet until a kelas class of the course takes
 * them (lastLeftClasses)
 */
async function scoresLeftBehind(tx: DbOrTx, profileId: string, term: string, classes: string[], seats: string[]): Promise<ScoreLeft[]> {
  if (!classes.length) return []
  return tx.select({ enrollmentId: enrollments.id, courseId: courses.id, code: courses.code, name: courses.name }).from(enrollments).innerJoin(courses, eq(courses.id, enrollments.courseId))
    .where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.termId, term), inArray(enrollments.offeringId, classes), eq(enrollments.leftReason, 'moved'), hasScore, notHeld(profileId, seats)))
    .orderBy(asc(courses.code))
}

/** The kelas the entry left last (its latest ended membership), unless that is `except` */
async function lastKelas(tx: DbOrTx, profileId: string, except: string): Promise<string | null> {
  const [m] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships)
    .where(and(eq(cohortMemberships.studentProfileId, profileId), isNotNull(cohortMemberships.endedAt))).orderBy(desc(cohortMemberships.endedAt)).limit(1)
  return m && m.cohortId !== except ? m.cohortId : null
}

// The earlier programs' rows marked status in this kelas's classes this term
const markedSeats = (tx: DbOrTx, profileId: string, term: string, kelas: string) =>
  and(earlierRow(profileId), eq(enrollments.leftReason, 'status'), eq(enrollments.termId, term), inClassesOf(tx, kelas))

/**
 * The earlier program's rows the student sat on in classes of `kelas` this term (continuedAsSql): marked status, not added
 * by hand, of a course the student holds no row of their own of (then the row was no seat). Read before a move or a
 * return changes the student's own rows.
 */
async function seatsIn(tx: DbOrTx, profileId: string, term: string, kelas: string): Promise<string[]> {
  return (await tx.select({ id: enrollments.id }).from(enrollments).where(and(
    markedSeats(tx, profileId, term, kelas), ne(enrollments.source, 'manual'),
    sql`not exists (select 1 from ${enrollments} own where own.student_profile_id = ${profileId} and own.term_id = ${term}
      and own.course_id = ${enrollments}.course_id and ${heldRowOf('own')})`,
  ))).map((r) => r.id)
}

// Such seats leave, marked moved as the student's own rows, once the new kelas gave the student a class of their course;
// copyScores then carries their nilai there. Kept marked status otherwise, so they still count for Luluskan
// (latestCourseNilai) with nowhere else to sit.
async function leaveSeats(tx: DbOrTx, seats: string[], joinedIds: string[]): Promise<string[]> {
  if (!seats.length || !joinedIds.length) return []
  return (await tx.update(enrollments).set({ leftReason: 'moved' }).where(and(inArray(enrollments.id, seats),
    inArray(enrollments.courseId, tx.select({ id: classOfferings.courseId }).from(classOfferings).where(inArray(classOfferings.id, joinedIds))),
  )).returning({ id: enrollments.id })).map((r) => r.id)
}

/**
 * A student who changes kelas leaves the old kelas's classes and, if `to` is given, joins the new one's; scores follow
 * (copyScores). `scoresLeft` are those this move leaves with nowhere to go: staff agree to that first (updateStudent).
 */
export async function moveClasses(tx: DbOrTx, profileId: string, from: string | null, to: string | null): Promise<{ left: number; joined: number; scoresMoved: ScoreMove[]; scoresLeft: ScoreLeft[] }> {
  const term = from || to ? (await openTerms(tx))?.active : null
  // The seats in the old kelas; from no kelas (the second save of a move in two), in the kelas the first save left
  const seatKelas = term ? from ?? (to ? await lastKelas(tx, profileId, to) : null) : null
  const behind = term && seatKelas ? await seatsIn(tx, profileId, term, seatKelas) : []
  // Nilai an earlier move left behind: A's, after A, then no kelas, then B, or after a B without the course (SAK-115). Read
  // before this move marks or revives any row
  const lastLeft = term && to ? await lastLeftClasses(tx, profileId, term, { unheld: behind }) : []
  const leftIds = from ? await leaveClasses(tx, profileId, 'moved', from) : []
  // Into a kelas from none while In house: rows an Urungkan of a Lulus or Naik program kept marked status, as their kelas no
  // longer fit, move on now as a return to In house moves them (followStatus); their scores follow below
  const active = to && !from ? term : null
  if (active) {
    const kept = and(eq(enrollments.studentProfileId, profileId), eq(enrollments.leftReason, 'status'), eq(enrollments.termId, active), ne(enrollments.source, 'manual'))
    const moved = await tx.update(enrollments).set({ leftReason: 'moved' }).where(kept).returning({ offeringId: enrollments.offeringId })
    leftIds.push(...moved.map((r) => r.offeringId))
  }
  const joinedIds = to ? await joinClasses(tx, profileId, to) : []
  // The seat ends with the move (no kelas in between counts), so the row's absensi runs to today, or to the day the later
  // program left In house (meetings.ts listedOn reads left_at once it is no seat). Only a row the Lanjut program itself
  // marked: one left earlier (the earlier program's Cuti) keeps its day.
  if (behind.length && from && from !== to) {
    const end = sql`case when (select cp.status from ${currentPeriods} cp where cp.student_profile_id = ${profileId}) = 'in_house' then now()
      else ${leftOn(sql`(select p.started_on from ${statusPeriods} p where p.student_profile_id = ${profileId} and p.current)`)} end`
    await tx.update(enrollments).set({ leftAt: end }).where(and(inArray(enrollments.id, behind),
      sql`(${enrollments.leftAt} at time zone 'Asia/Makassar')::date >= (select (n.created_at at time zone 'Asia/Makassar')::date from ${studentProfiles} n where n.id = ${profileId})`))
  }
  const seats = await leaveSeats(tx, behind, joinedIds)
  // Onto a class of the new kelas where an earlier program's row sits (joinClasses skips it as the student's seat there):
  // the scores the student had in the old kelas go onto that row
  const seatsTo = term && to && from !== to ? (await tx.select({ id: enrollments.id }).from(enrollments).where(markedSeats(tx, profileId, term, to))).map((r) => r.id) : []
  const scoresMoved = term ? await copyScores(tx, profileId, term, { left: { classes: [...leftIds, ...lastLeft], seats }, joined: { classes: joinedIds, seats: seatsTo } }) : []
  const scoresLeft = term ? await scoresLeftBehind(tx, profileId, term, leftIds, seatsTo) : []
  return { left: leftIds.length + seats.length, joined: joinedIds.length, scoresMoved, scoresLeft }
}

/**
 * Share-locks the open kelas of these entries in id order, the order Buat kelas kuliah locks them in (for update), so a
 * return to In house (followStatus) and a run for that kelas never cross: the join waits for the run's new classes, or the
 * run sees the student In house. A step over many students takes them all first, so the lock each one's followStatus then
 * takes is held already and never waits out of order.
 */
export async function lockOpenKelas(tx: DbOrTx, profileIds: string[]): Promise<void> {
  if (!profileIds.length) return
  await tx.select({ id: cohorts.id }).from(cohorts).where(inArray(cohorts.id, tx.select({ id: cohortMemberships.cohortId }).from(cohortMemberships)
    .where(and(inArray(cohortMemberships.studentProfileId, profileIds), isNull(cohortMemberships.endedAt))))).orderBy(asc(cohorts.id)).for('share')
}

/**
 * Classes follow a status change (the owner, 2026-11-20): leaving In house keeps this term's classes on their lists, marked;
 * coming back In house, from Cuti, from the tempat magang or by an undo, brings them back and joins the kelas's classes.
 * Called by every status step and undo (addStep, removeLatestPeriod); what moved is audited as student.classes_followed,
 * naming the classes, next to the status change's own row.
 */
export async function followStatus(tx: DbOrTx, profileId: string, from: StudentStatus, to: StudentStatus, actor?: Actor, lulusAt?: Date): Promise<void> {
  if (from === to) return
  // Lulus ends the kelas membership (the owner, 2026-11-27): a graduate no longer counts in the kelas. Its Urungkan (`lulusAt`:
  // when the Lulus period was made) opens the membership Lulus ended again, while the kelas still fits (Tahun masuk and
  // Gelombang masuk stay editable on a Lulus entry); first, so the classes below follow it
  if (to === 'lulus') await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, profileId), isNull(cohortMemberships.endedAt)))
  // The kelas share-locked first: a gelombang change (cohorts/service.ts updateCohort) sees only open memberships, so it
  // either lands before this reads the kelas or waits and then finds the student back in it
  if (from === 'lulus' && lulusAt) await tx.select({ id: cohorts.id }).from(cohorts).where(inArray(cohorts.id, tx.select({ id: cohortMemberships.cohortId }).from(cohortMemberships)
    .where(and(eq(cohortMemberships.studentProfileId, profileId), sql`${cohortMemberships.endedAt} >= ${lulusAt.toISOString()}::timestamptz`)))).for('share')
  if (from === 'lulus' && lulusAt) await tx.execute(sql`update ${cohortMemberships} set ended_at = null where id = (
    select m.id from ${cohortMemberships} m join ${cohorts} c on c.id = m.cohort_id join ${studentProfiles} p on p.id = m.student_profile_id
    where m.student_profile_id = ${profileId} and m.ended_at >= ${lulusAt.toISOString()}::timestamptz
    and c.jurusan_id = p.jurusan_id and c.intake_year = p.intake_year and c.intake_wave = p.intake_wave
    and not exists (select 1 from ${cohortMemberships} o where o.student_profile_id = ${profileId} and o.ended_at is null)
    order by m.ended_at desc limit 1)`)
  let left: string[] = []
  let joined: string[] = []
  let scoresMoved: ScoreMove[] = []
  if (from === 'in_house') left = await leaveClasses(tx, profileId, 'status')
  else if (to === 'in_house') {
    await lockOpenKelas(tx, [profileId])
    const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, profileId), isNull(cohortMemberships.endedAt)))
    const t = await openTerms(tx)
    // A kelas move made while away gave the seats in the kelas left nowhere to go (moveClasses): they follow now
    const lastOther = open && t?.active ? await lastKelas(tx, profileId, open.cohortId) : null
    const behind = t?.active && lastOther ? await seatsIn(tx, profileId, t.active, lastOther) : []
    // Back from Lulus or Naik program into no kelas (it no longer fits): its classes stay left, marked status and still
    // counted, or they would sit in a kelas it is not in
    if (t?.active && (open || (from !== 'lulus' && from !== 'naik_program'))) {
      const away = and(eq(enrollments.studentProfileId, profileId), eq(enrollments.leftReason, 'status'), eq(enrollments.termId, t.active))
      // A kelas the student no longer belongs to (moved or taken out while away; leaveClasses kept its rows marked status):
      // its rows leave with the move now, as offerings/service.ts restoreOffering decides, and their scores follow below
      const elsewhere = open ? notInArray(enrollments.offeringId, tx.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, open.cohortId))) : undefined
      left = (await tx.update(enrollments).set({ leftReason: 'moved' }).where(and(away, ne(enrollments.source, 'manual'), elsewhere)).returning({ offeringId: enrollments.offeringId })).map((r) => r.offeringId)
      // The rest come back, a retake by hand in another kelas's class too: it was left only because of the status
      joined = (await tx.update(enrollments).set({ leftAt: null, leftReason: null }).where(away).returning({ offeringId: enrollments.offeringId })).map((r) => r.offeringId)
    }
    if (open) joined = [...new Set([...joined, ...(await joinClasses(tx, profileId, open.cohortId))])]
    if (t?.active) {
      // The seats leave first: copyScores reads the nilai of rows marked moved
      const seats = await leaveSeats(tx, behind, joined)
      scoresMoved = await copyScores(tx, profileId, t.active, { left: { classes: left, seats }, joined: { classes: joined } })
    }
  }
  // A Lulus entry's rows in every semester never started go, also while no semester is active (leaveClasses then moves
  // nothing): they can never take nilai, and Mulai of that semester would mark them left and counted for Luluskan
  if (to === 'lulus') {
    await classRowsShared(tx)
    const gone = await tx.delete(enrollments).where(and(eq(enrollments.studentProfileId, profileId), deletable)).returning({ offeringId: enrollments.offeringId })
    left = [...new Set([...left, ...gone.map((r) => r.offeringId)])]
  }
  if (left.length || joined.length) {
    await recordAudit({ actorId: actor?.id ?? null, action: 'student.classes_followed', entityType: 'student', entityId: profileId, after: { from, to, classesLeft: left, classesJoined: joined, ...(scoresMoved.length && { scoresMoved }) }, ip: actor?.ip ?? null }, tx)
  }
}

/**
 * Aktifkan semester brings every class list in step with who studies now. While no term is active nothing moves (a status
 * change or a kelas move then only waits), so the term that becomes active catches up: a student no longer In house is
 * marked left in its classes, and every In house kelas member joins their kelas's classes.
 */
export async function syncActiveTerm(tx: DbOrTx): Promise<{ classesLeft: number; classesJoined: number }> {
  const t = await openTerms(tx)
  if (!t) return { classesLeft: 0, classesJoined: 0 }
  const notInHouse = sql`(select cp.status from ${currentPeriods} cp where cp.student_profile_id = ${enrollments.studentProfileId}) <> 'in_house'`
  const marked = t.active ? await tx.update(enrollments).set({ leftAt: leftOn(leftInHouseOn), leftReason: 'status' }).where(and(isNull(enrollments.leftAt), eq(enrollments.termId, t.active), notInHouse)).returning({ id: enrollments.id }) : []
  const gone = t.later.length ? await tx.delete(enrollments).where(and(isNull(enrollments.leftAt), inArray(enrollments.termId, t.later), notInHouse, deletable)).returning({ id: enrollments.id }) : []
  const members = await tx.select({ profileId: cohortMemberships.studentProfileId, cohortId: cohortMemberships.cohortId }).from(cohortMemberships)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, cohortMemberships.studentProfileId))
    .where(and(isNull(cohortMemberships.endedAt), eq(currentPeriods.status, 'in_house')))
  let classesJoined = 0
  for (const m of members) classesJoined += (await joinClasses(tx, m.profileId, m.cohortId)).length
  return { classesLeft: marked.length + gone.length, classesJoined }
}
