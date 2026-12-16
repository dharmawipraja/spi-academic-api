/*
This oracle owns the transkrip of one program entry (spec 2026-12-06-template-spi §2), as the transkrip document and the
student page show it, and the response schema the web's types come from. It owns `src/modules/students/transkrip.ts`
(transkripOf, its call tree with examAveragesOf, and the Transkrip and TranskripRow schemas) and `src/modules/students/letter-grade.ts`;
the SQL it reads (latestCourseNilai, priorGradesSql, the exam averages) is checked through it and mutated by hand in
oracle-mutants/transkrip.

```ts
await transkripOf(tx, profileId)
// → { rows: [{ no: 1, nameIndonesian, name, kredit: 2, angka: 88, letter: 'A-', kn: 7.5, source: 'sebelum_sistem' }, …],
//     totalKredit, totalKn, ipk, missing, failed }
```

Why it matters: the transkrip is what a graduate takes away, and Luluskan and the wisuda read the same nilai. A retake that
counts the wrong attempt, a prior grade that shows beside its class, or an IPK off by a hundredth is printed and signed.

Four parts decide it: which attempt of each mata kuliah counts, whether a nilai sebelum sistem stands in, the two exams,
and the letter table.

The laws (approved by dharmawipraja, 2026-12-11: laws 1-5 as proposed, then the clauses from the code's documented
rules and laws 6 and 7):
1. The rows: each mata kuliah of the entry and the entries it continued from appears at most once, with the final of the
   attempt that counts, or, when that attempt has no final, the latest entry's nilai sebelum sistem; then the magang, then
   a D3's tugas akhir; mata kuliah by semester, then code. The attempt that counts: of the rows in a started semester not
   left for a move, a removal or a cancellation, the latest semester, then the later entry; a row with no nilai at all
   doesn't replace when another passed. A later entry's classes, and a magang of another entry (D1 to D2 or D3), never count.
2. Missing and failed: a nilai not there yet (a class row with no final and no prior grade, a course of the entry's
   kurikulum in a semester its chain attended no class in, with no class row of its own and no prior grade, an exam with
   no average or no exam at all) counts in `missing`; a nilai of 0 counts in `failed`, a class 0 over a prior grade too.
   Neither is a row. (The kurikulum clause: decision by dharmawipraja, 2026-12-13, SAK-70.)
3. Each row: Kredit is the class's SKS (the course's when the class has none), the prior grade's own, 600 or 900 for the
   magang, 4 for the tugas akhir; Angka the nilai rounded half-up to 1 decimal; Huruf and points A 4 from 91, A- 3.75
   from 88, B+ 3.5 from 85, B 3 from 80, else B- 2.75; K.N Kredit × points; No from 1.
4. The totals: TOTAL is ΣKredit and ΣK.N; IPK is ΣK.N ÷ ΣKredit rounded half-up to 2 decimals, empty with no rows.
5. The nilai: a final is the weighted mean of the class's components rounded to 2 decimals, empty while a component with
   weight above 0 is empty; an exam's nilai is the mean of its three graders' results (each Σ score × weight ÷ 100 rounded
   to 2 decimals, over the exam's frozen weights or the defaults), rounded to 2 decimals, empty unless all three have one.
6. Not found: an id that names no entry is refused with 404 STUDENT_NOT_FOUND.
7. The schema: what transkripOf returns passes a strict parse through the published Transkrip schema unchanged; the web's
   types are generated from it (openapi.json, gen:api).

How the oracle knows. Each history is one student: one entry, or a D1 entry and the one that continued it, the
transkrip asked for either; up to four mata kuliah, each with up to three attempts (entry, term, semester, the class's
own SKS or none, a weight set, five component scores, left or not) and a prior grade per entry; a magang and a D3's
tugas akhir with up to three graders; a kurikulum semester of the asked entry's program for some of the mata kuliah;
and, in about half, a neighbour student with its own nilai in the same courses and
its own exams, written first, so a query that loses its student filter reads the neighbour's. The driver writes it in a
transaction, reads `transkripOf`, and rolls back. The
model works in whole hundredths from the rules above, never from SQL.

Limits. Terms of three academic years, the last not started; one magang at most, on the asked entry or the other; a
magang carried from a D2 entry to a D3 one is not generated. All rows of one history share created_at (one
transaction), and the unique index allows one counted row per entry, term and course, so the newest-row tiebreak never
decides here. Course codes are capitals and digits; the order by code is theirs. Exam weights are the defaults or one
other frozen set.
*/
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
import { eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { examGrades, magang, tugasAkhir } from '../magang/schema.ts'
import { insertMagang } from '../magang/service.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { partners } from '../partners/schema.ts'
import { terms } from '../terms/schema.ts'
import { usualTermDates } from '../terms/service.ts'
import { firstPeriod } from './periods.ts'
import { priorCourseGrades, studentProfiles, students } from './schema.ts'
import { z } from '@hono/zod-openapi'
import { Transkrip as TranskripSchema, TranskripRow as TranskripRowSchema, transkripOf } from './transkrip.ts'
import type { Transkrip } from './transkrip.ts'
import { firstRow } from '../../lib/rows.ts'
import { defined } from '../../lib/test-support.ts'

// Before any term starts, whatever the clocks of Node and Postgres say: a semester filled after the chain went past it
// is not owed (SAK-94), and no history here has one
const KURIKULUM_MADE = new Date('2000-01-01T00:00:00Z')

// ---- Histories --------------------------------------------------------------------------------------------------

const LEVELS = ['d1', 'd2', 'd3'] as const
type Level = (typeof LEVELS)[number]
const CODES = ['MK1', 'MK10', 'MK2', 'AB3', 'B12', 'MK1A'] as const
const WEIGHTS = [[20, 10, 10, 35, 25], [0, 0, 0, 0, 100], [50, 0, 0, 0, 50], [0, 30, 0, 30, 40]] as const
const LEFT = [null, 'status', 'moved', 'removed', 'cancelled'] as const
// The terms by rank: three academic years, ganjil then genap; the last not started
const TERMS = 5
const STARTED = 4
const PEMBIMBING = ['format', 'bimbingan', 'ketepatan'] as const
const PENGUJI = ['pendahuluan', 'teori', 'pembahasan', 'presentasi', 'materi'] as const
const DEFAULT_WEIGHTS = { pembimbing: [40, 30, 30], penguji: [20, 20, 20, 20, 20] }
const FROZEN = { pembimbing: [50, 25, 25], penguji: [10, 30, 30, 15, 15] }

// A score in hundredths, or null: empty, 0, the edges of the letters, 100, or any
const EDGES = [1, 7994, 7995, 8495, 8795, 9095, 10000] as const
const score = fc.oneof({ weight: 1, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constant(0) },
  { weight: 2, arbitrary: fc.constantFrom(...EDGES) }, { weight: 4, arbitrary: fc.integer({ min: 0, max: 10000 }) })
type Score = number | null
const scores = (n: number) => fc.oneof(fc.array(score, { minLength: n, maxLength: n }), score.map((s) => Array.from({ length: n }, () => s)))

const attempt = fc.record({
  entry: fc.integer({ min: 0, max: 1 }), term: fc.integer({ min: 0, max: TERMS - 1 }), semester: fc.integer({ min: 1, max: 6 }),
  sks: fc.integer({ min: 0, max: 4 }), weights: fc.integer({ min: 0, max: WEIGHTS.length - 1 }), scores: scores(5),
  left: fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: LEFT.length - 1 }) }),
})
const prior = fc.option(fc.record({ semester: fc.integer({ min: 1, max: 6 }), sks: fc.integer({ min: 1, max: 4 }), score }), { freq: 2 })
const course = fc.record({
  code: fc.integer({ min: 0, max: CODES.length - 1 }), sks: fc.integer({ min: 1, max: 4 }), indo: fc.boolean(),
  attempts: fc.array(attempt, { maxLength: 3 }), prior: fc.tuple(prior, prior),
  // Its kurikulum semester in the asked entry's program, an index into that program's kuliah semesters
  kurikulum: fc.option(fc.integer({ min: 0, max: 2 }), { freq: 2 }),
})
const exam = fc.option(fc.record({
  frozen: fc.boolean(), graders: fc.tuple(fc.option(scores(3), { freq: 6 }), fc.option(scores(5), { freq: 6 }), fc.option(scores(5), { freq: 6 })),
}), { freq: 5 })
const history = fc.record({
  level: fc.integer({ min: 0, max: 2 }), two: fc.boolean(), askEarlier: fc.boolean(), magangOnOther: fc.boolean(), neighbour: fc.boolean(),
  courses: fc.array(course, { maxLength: 4 }), magang: exam, ta: exam,
})

type Attempt = { entry: number; term: number; semester: number; sks: number; weights: number; scores: Score[]; left: number }
type Prior = { semester: number; sks: number; score: Score }
type Course = { code: number; sks: number; indo: boolean; attempts: Attempt[]; prior: [Prior | null, Prior | null]; kurikulum: number | null }
type Exam = { frozen: boolean; graders: [Score[] | null, Score[] | null, Score[] | null] }
type History = { level: number; two: boolean; askEarlier: boolean; magangOnOther: boolean; neighbour: boolean; courses: Course[]; magang: Exam | null; ta: Exam | null }

// ---- Plan: the student as stored ---------------------------------------------------------------------------------

type PlanAttempt = { entry: number; term: number; semester: number; sks: number | null; weights: readonly number[]; scores: Score[]; left: (typeof LEFT)[number] }
// kurikulum: the semester of the asked entry's program kurikulum that holds the course, or null when none does
type PlanCourse = { code: string; sks: number; nameIndonesian: string | null; attempts: PlanAttempt[]; prior: { entry: number; semester: number; sks: number; score: number }[]; kurikulum: number | null }
type PlanExam = { weights: typeof DEFAULT_WEIGHTS; frozen: boolean; graders: (Score[] | null)[] }
// neighbour: another student, a D3 written first, with its own nilai in the same courses and its own exams
type Plan = { levels: Level[]; asked: number; neighbour: boolean; courses: PlanCourse[]; magang: { on: number; exam: PlanExam } | null; ta: PlanExam | null }

// The semesters with kuliah in each program (SPI, 2026-12-01): a kurikulum package holds courses only there
const KULIAH: Record<Level, number[]> = { d1: [1], d2: [1, 2], d3: [1, 2, 5] }

const planExam = (e: Exam): PlanExam => ({ weights: e.frozen ? FROZEN : DEFAULT_WEIGHTS, frozen: e.frozen, graders: e.graders })

function resolve(h: History): Plan {
  const entries = h.two ? 2 : 1
  // A continued entry is a D1 one, its continuation a D2 or D3 (one entry per program: student_profiles_one_per_program)
  const levels: Level[] = h.two ? ['d1', h.level === 2 ? 'd3' : 'd2'] : [defined(LEVELS[h.level], 'level')]
  const asked = h.two && h.askEarlier ? 0 : entries - 1
  const used = new Set<number>()
  const plannedCourses: PlanCourse[] = []
  for (const c of h.courses) {
    // One course per code: the next free one
    let code = c.code
    while (used.has(code)) code = (code + 1) % CODES.length
    used.add(code)
    // The unique index: one counted row per entry, term and course
    const counted = new Set<string>()
    const attempts: PlanAttempt[] = []
    for (const a of c.attempts) {
      const entry = a.entry % entries
      const left = defined(LEFT[a.left], 'left')
      if (left === null || left === 'status') {
        if (counted.has(`${entry}:${a.term}`)) continue
        counted.add(`${entry}:${a.term}`)
      }
      attempts.push({ entry, term: a.term, semester: a.semester, sks: a.sks === 0 ? null : a.sks, weights: defined(WEIGHTS[a.weights], 'weights'), scores: a.scores, left })
    }
    const priors = c.prior.flatMap((p, entry) => (p && entry < entries && p.score !== null ? [{ entry, semester: p.semester, sks: p.sks, score: p.score }] : []))
    const kuliah = KULIAH[defined(levels[asked], 'asked level')]
    const kurikulum = c.kurikulum === null ? null : defined(kuliah[c.kurikulum % kuliah.length], 'kurikulum semester')
    const courseCode = defined(CODES[code], 'code')
    plannedCourses.push({ code: courseCode, sks: c.sks, nameIndonesian: c.indo ? `Mata Kuliah ${courseCode} (ID)` : null, attempts, prior: priors, kurikulum })
  }
  return {
    levels, asked, neighbour: h.neighbour, courses: plannedCourses,
    magang: h.magang ? { on: h.two && h.magangOnOther ? 1 - asked : asked, exam: planExam(h.magang) } : null,
    ta: h.ta && levels[asked] === 'd3' ? planExam(h.ta) : null,
  }
}

// ---- Model ------------------------------------------------------------------------------------------------------

type Row = Transkrip['rows'][number]
// notTaken by name and semester: the stored codes carry the history's key
type Expected = Omit<Transkrip, 'rows' | 'notTaken'> & { rows: Row[]; notTaken: { name: string; semester: number }[] }
type Line = { semester: number; code: string; nameIndonesian: string | null; name: string; kredit: number; nilai: number; source: Row['source'] }

const half = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d)) // n ÷ d rounded half-up, n ≥ 0
/** A class row's final in hundredths: empty while a weighed component is empty */
function finalOf(a: PlanAttempt): number | null {
  if (a.scores.some((s, i) => s === null && defined(a.weights[i]) > 0)) return null
  return half(a.scores.reduce((t: number, s, i) => t + (s ?? 0) * defined(a.weights[i]), 0), 100)
}
const noNilai = (a: PlanAttempt) => a.scores.every((s) => s === null)
/** The rows that count at all for the asked entry: in its chain, a started semester, not left but for a status */
const candidates = (plan: Plan, c: PlanCourse) => c.attempts.filter((a) => a.entry <= plan.asked && a.term < STARTED && (a.left === null || a.left === 'status'))
/** The attempt that counts: a row with no nilai never replaces when one passed; then the latest term, then the later entry */
function counted(plan: Plan, c: PlanCourse): PlanAttempt | null {
  const rows = candidates(plan, c)
  const passed = rows.some((a) => (finalOf(a) ?? 0) > 0)
  const pool = passed ? rows.filter((a) => !noNilai(a)) : rows
  return pool.reduce<PlanAttempt | null>((best, a) => (!best || a.term > best.term || (a.term === best.term && a.entry > best.entry) ? a : best), null)
}
/** The semesters the asked entry's chain attended: those of every counted row, of any course */
const attended = (plan: Plan) => new Set(plan.courses.flatMap((c) => candidates(plan, c).map((a) => a.semester)))
/** A kurikulum course never taken here: its semester attended by no row of the chain, and no row or prior grade of its own */
const notTaken = (plan: Plan, c: PlanCourse) => c.kurikulum !== null && !attended(plan).has(c.kurikulum) && !candidates(plan, c).length && !priorOf(plan, c)
const priorOf = (plan: Plan, c: PlanCourse) => c.prior.filter((p) => p.entry <= plan.asked).reduce<PlanCourse['prior'][number] | null>((b, p) => (!b || p.entry > b.entry ? p : b), null)

function graderResults(e: PlanExam): (number | null)[] {
  return e.graders.map((g, i) => {
    if (!g || g.some((s) => s === null)) return null
    const w = i === 0 ? e.weights.pembimbing : e.weights.penguji
    return half(g.reduce((t: number, s, j) => t + s! * defined(w[j]), 0), 100)
  })
}
function examNilai(e: PlanExam | null): number | null {
  if (!e) return null
  const r = graderResults(e)
  return r.every((x) => x !== null) ? half(r.reduce((t: number, x) => t + x!, 0), 3) : null
}

const LETTERS = [[910, 'A', 16], [880, 'A-', 15], [850, 'B+', 14], [800, 'B', 12]] as const // tenths, quarter points

function expectedTranskrip(plan: Plan): Expected {
  const lines: Line[] = []
  let missing = 0
  for (const c of plan.courses) {
    const name = `Mata Kuliah ${c.code}`
    const a = counted(plan, c)
    const p = priorOf(plan, c)
    const f = a ? finalOf(a) : null
    if (a && f !== null) lines.push({ semester: a.semester, code: c.code, nameIndonesian: c.nameIndonesian, name, kredit: a.sks ?? c.sks, nilai: f, source: 'kuliah' })
    else if (p) lines.push({ semester: p.semester, code: c.code, nameIndonesian: c.nameIndonesian, name, kredit: p.sks, nilai: p.score, source: 'sebelum_sistem' })
    else if (a || notTaken(plan, c)) missing++
  }
  lines.sort((x, y) => x.semester - y.semester || (x.code < y.code ? -1 : x.code > y.code ? 1 : 0))
  const level = plan.levels[plan.asked]
  const ujian = plan.magang && plan.magang.on === plan.asked ? examNilai(plan.magang.exam) : null
  const exams: (Omit<Line, 'nilai'> & { nilai: number | null })[] = [{ semester: 0, code: '', nilai: ujian, kredit: level === 'd1' ? 600 : 900, source: 'magang', nameIndonesian: 'Praktek Kerja Lapangan', name: 'On The Job Training' }]
  if (level === 'd3') exams.push({ semester: 0, code: '', nilai: examNilai(plan.ta), kredit: 4, source: 'tugas_akhir', nameIndonesian: 'Tugas Akhir', name: 'Final Paper' })
  for (const e of exams) {
    if (e.nilai === null) missing++
    else lines.push({ ...e, nilai: e.nilai })
  }
  const passed = lines.filter((l) => l.nilai > 0)
  let kredit = 0
  let quarters = 0
  const rows = passed.map((l, i): Row => {
    const tenths = half(l.nilai, 10)
    const [, letter, q] = LETTERS.find(([min]) => tenths >= min) ?? [0, 'B-', 11]
    kredit += l.kredit
    quarters += l.kredit * q
    return { no: i + 1, nameIndonesian: l.nameIndonesian, name: l.name, kredit: l.kredit, angka: tenths / 10, letter, kn: (l.kredit * q) / 4, source: l.source }
  })
  // IPK in hundredths: ΣK.N ÷ ΣKredit × 100 = quarters × 25 ÷ kredit
  const notTakenCourses = plan.courses.filter((c) => notTaken(plan, c)).sort((x, y) => x.kurikulum! - y.kurikulum! || (x.code < y.code ? -1 : x.code > y.code ? 1 : 0))
    .map((c) => ({ name: `Mata Kuliah ${c.code}`, semester: c.kurikulum! }))
  return { rows, totalKredit: kredit, totalKn: quarters / 4, ipk: kredit ? half(quarters * 25, kredit) / 100 : null, missing, failed: lines.length - passed.length, notTaken: notTakenCourses }
}

// ---- States ------------------------------------------------------------------------------------------------------

const STATES = [
  'a retake', 'an empty row after a pass', 'a later 0 counts over a pass', 'two entries in one semester', 'an earlier entry\'s class counts',
  'a later entry left out', 'a left row left out', 'left for a status counts', 'a semester not started', 'the class\'s own sks',
  'an empty component weighed 0', 'a prior grade covers no final', 'a prior grade hidden by a final', 'prior grades on two entries',
  'a class 0 over a prior grade', 'a prior grade of 0', 'an exam of 0', 'an exam short of a result', 'no magang',
  'a magang of the other entry', 'frozen exam weights', 'a D3 with no tugas akhir', 'a tugas akhir row', 'an angka at a letter edge',
  'one semester, ordered by code', 'an IPK on a half', 'no rows', 'an empty row after a 0', 'an exam nilai ending in 5 hundredths', 'a neighbour student',
  'a kurikulum course never taken here', 'a kurikulum course of a semester attended', 'a kurikulum course covered by a prior grade',
] as const

function states(plan: Plan): string[] {
  const out = new Set<string>()
  const e = expectedTranskrip(plan)
  for (const c of plan.courses) {
    const rows = candidates(plan, c)
    const a = counted(plan, c)
    const f = a ? finalOf(a) : null
    const p = priorOf(plan, c)
    if (rows.length > 1) out.add('a retake')
    if (a && rows.some((r) => noNilai(r) && (r.term > a.term || (r.term === a.term && r.entry > a.entry)))) out.add('an empty row after a pass')
    if (f === 0 && rows.some((r) => (finalOf(r) ?? 0) > 0)) out.add('a later 0 counts over a pass')
    if (rows.some((r) => rows.some((s) => s.term === r.term && s.entry !== r.entry))) out.add('two entries in one semester')
    if (a && a.entry < plan.asked) out.add('an earlier entry\'s class counts')
    if (c.attempts.some((r) => r.entry > plan.asked)) out.add('a later entry left out')
    if (c.attempts.some((r) => r.entry <= plan.asked && r.term < STARTED && r.left !== null && r.left !== 'status')) out.add('a left row left out')
    if (a?.left === 'status' && f !== null) out.add('left for a status counts')
    if (c.attempts.some((r) => r.entry <= plan.asked && r.term >= STARTED)) out.add('a semester not started')
    if (a && a.sks !== null && (f ?? 0) > 0) out.add('the class\'s own sks')
    if (a && f !== null && a.scores.some((s, i) => s === null && a.weights[i] === 0)) out.add('an empty component weighed 0')
    if (p && a && f === null) out.add('a prior grade covers no final')
    if (p && f !== null && f > 0) out.add('a prior grade hidden by a final')
    if (c.prior.filter((q) => q.entry <= plan.asked).length > 1) out.add('prior grades on two entries')
    if (p && f === 0) out.add('a class 0 over a prior grade')
    if (p && p.score === 0 && f === null) out.add('a prior grade of 0')
    if (a && noNilai(a) && rows.some((r) => finalOf(r) === 0)) out.add('an empty row after a 0')
    if (notTaken(plan, c)) out.add('a kurikulum course never taken here')
    if (c.kurikulum !== null && !rows.length && !p && attended(plan).has(c.kurikulum)) out.add('a kurikulum course of a semester attended')
    if (c.kurikulum !== null && !rows.length && p && !attended(plan).has(c.kurikulum)) out.add('a kurikulum course covered by a prior grade')
  }
  const exams = [plan.magang && plan.magang.on === plan.asked ? plan.magang.exam : null, plan.ta]
  for (const x of exams) {
    if (!x) continue
    const r = graderResults(x)
    if (examNilai(x) === 0) out.add('an exam of 0')
    if (r.filter((v) => v !== null).length === 2) out.add('an exam short of a result')
    if (x.frozen && examNilai(x) !== null) out.add('frozen exam weights')
    // Rounded to 2 decimals, then the Angka to 1: 80.0467 is 80.05, so 80.1, not 80.0
    if ((examNilai(x) ?? 0) % 10 === 5) out.add('an exam nilai ending in 5 hundredths')
  }
  if (!plan.magang) out.add('no magang')
  else if (plan.magang.on !== plan.asked) out.add('a magang of the other entry')
  if (plan.levels[plan.asked] === 'd3') out.add(plan.ta ? 'a tugas akhir row' : 'a D3 with no tugas akhir')
  if (e.rows.some((r) => [80, 85, 88, 91].includes(r.angka) && r.source !== 'magang')) out.add('an angka at a letter edge')
  if (plan.courses.some((c, i) => plan.courses.some((d, j) => i !== j && semesterOf(plan, c) !== null && semesterOf(plan, c) === semesterOf(plan, d)))) out.add('one semester, ordered by code')
  // IPK × 100 on a half: ΣK.N × 200 ÷ ΣKredit an odd whole number
  if (e.totalKredit && (e.totalKn * 200) % e.totalKredit === 0 && ((e.totalKn * 200) / e.totalKredit) % 2 === 1) out.add('an IPK on a half')
  if (e.rows.length === 0) out.add('no rows')
  if (plan.neighbour) out.add('a neighbour student')
  return [...out]
}
/** The semester a course's line sorts by, when it has one */
function semesterOf(plan: Plan, c: PlanCourse): number | null {
  const a = counted(plan, c)
  if (a && finalOf(a) !== null) return a.semester
  return priorOf(plan, c)?.semester ?? null
}

// ---- Constructed histories --------------------------------------------------------------------------------------

const S = (s: Score): Score[] => [s, s, s, s, s]
const at = (o: Partial<Attempt> & { term: number; scores: Score[] }): Attempt => ({ entry: 0, semester: 1, sks: 0, weights: 0, left: 0, ...o })
const mk = (code: number, attempts: Attempt[], prior: [Prior | null, Prior | null] = [null, null], o: Partial<Course> = {}): Course => ({ code, sks: 2, indo: false, attempts, prior, kurikulum: null, ...o })
const pass80: Exam = { frozen: false, graders: [[8000, 8000, 8000], S(8000), S(8000)] }
const one = (courses: Course[], o: Partial<History> = {}): History => ({ level: 1, two: false, askEarlier: false, magangOnOther: false, neighbour: true, courses, magang: pass80, ta: null, ...o })

const constructed: { name: string; enters: string[]; build: () => History }[] = [
  // A D2 from before the system (SAK-70): MK1 and MK2 in semester 1 of its kurikulum, never taken here, MK2 with a prior 80;
  // AB3 of semester 2 attended through MK10's class there, with no row of its own; the neighbour attends semester 1
  { name: 'kurikulum not taken here', enters: ['a kurikulum course never taken here', 'a kurikulum course covered by a prior grade', 'a kurikulum course of a semester attended', 'a neighbour student'],
    build: () => one([mk(0, [], [null, null], { kurikulum: 0 }), mk(2, [], [{ semester: 1, sks: 2, score: 8000 }, null], { kurikulum: 0 }), mk(1, [at({ term: 1, semester: 2, scores: S(8500) })]), mk(3, [], [null, null], { kurikulum: 1 })]) },
  // MK1: a class 0 in 2024 genap over a prior 85; no magang: no rows, one missing, one failed (decision 2026-12-11)
  { name: 'class 0 over a prior 85', enters: ['a class 0 over a prior grade', 'no magang', 'no rows'],
    build: () => one([mk(0, [at({ term: 3, scores: S(0) })], [{ semester: 1, sks: 2, score: 8500 }, null])], { magang: null }) },
  // MK2 passed 80 in 2023 ganjil, an empty row in 2024 ganjil, a 0 later in 2024 genap for MK10 over its 85
  { name: 'retakes', enters: ['a retake', 'an empty row after a pass', 'a later 0 counts over a pass', 'an angka at a letter edge'],
    build: () => one([mk(2, [at({ term: 0, scores: S(8000) }), at({ term: 2, scores: S(null), semester: 3 })]), mk(1, [at({ term: 0, scores: S(8500) }), at({ term: 3, scores: S(0) })])]) },
  // A D1 entry continued by a D3: MK1 in 2023 genap on both, the D3's counts; the D1's AB3 counts; the D3's own magang and tugas akhir
  { name: 'two entries', enters: ['two entries in one semester', 'an earlier entry\'s class counts', 'prior grades on two entries', 'a tugas akhir row', 'frozen exam weights', 'a neighbour student'],
    build: () => one([mk(0, [at({ term: 1, scores: S(7000) }), at({ entry: 1, term: 1, scores: S(9095) })]), mk(3, [at({ term: 0, scores: S(8795), semester: 2 })], [{ semester: 2, sks: 1, score: 6000 }, { semester: 3, sks: 3, score: 9000 }])],
      { level: 2, two: true, ta: { frozen: true, graders: [[9000, 8000, 7000], S(8500), [10000, 9000, 8000, 7000, 6000]] } }) },
  // The earlier D1 entry asked: the D2's MK1 and magang are left out
  { name: 'earlier entry asked', enters: ['a later entry left out', 'a magang of the other entry'],
    build: () => one([mk(0, [at({ term: 0, scores: S(9000) }), at({ entry: 1, term: 3, scores: S(0) })])], { two: true, askEarlier: true, magangOnOther: true }) },
  // MK1: a row moved away in 2024 genap with 0, one left for a status in 2024 ganjil with 85; a class not started yet
  { name: 'left rows', enters: ['a left row left out', 'left for a status counts', 'a semester not started'],
    build: () => one([mk(0, [at({ term: 3, scores: S(0), left: 2 }), at({ term: 2, scores: S(8500), left: 1 }), at({ term: 4, scores: S(null) })])]) },
  // MK1 with 4 SKS in its class, MK2 weighed only on ujian with the rest empty, both semester 1
  { name: 'class sks and weights', enters: ['the class\'s own sks', 'an empty component weighed 0', 'one semester, ordered by code'],
    build: () => one([mk(0, [at({ term: 0, scores: S(9000), sks: 4 })]), mk(2, [at({ term: 0, scores: [null, null, null, null, 7995], weights: 1 })])]) },
  // MK1 with no final yet, a prior 0 standing in; MK10 graded 90 over a prior 70
  { name: 'prior grades', enters: ['a prior grade covers no final', 'a prior grade of 0', 'a prior grade hidden by a final'],
    build: () => one([mk(0, [at({ term: 2, scores: [8000, null, 8000, 8000, 8000] })], [{ semester: 1, sks: 2, score: 0 }, null]), mk(1, [at({ term: 0, scores: S(9000) })], [{ semester: 1, sks: 2, score: 7000 }, null])]) },
  // A D3 with no tugas akhir; the magang averages 0
  { name: 'exams', enters: ['a D3 with no tugas akhir', 'an exam of 0', 'a neighbour student'],
    build: () => one([], { level: 2, magang: { frozen: false, graders: [S(0).slice(0, 3), S(0), S(0)] } }) },
  // MK1: a 0 in 2023 ganjil, then an empty row in 2024 ganjil: no pass, so the empty row counts and the nilai is missing
  { name: 'empty row after a 0', enters: ['an empty row after a 0'],
    build: () => one([mk(0, [at({ term: 0, scores: S(0) }), at({ term: 2, scores: S(null) })])]) },
  // A magang graded 80.04, 80.05 and 80.05: 80.0467, so 80.05, so Angka 80.1
  { name: 'exam rounded twice', enters: ['an exam nilai ending in 5 hundredths'],
    build: () => one([], { magang: { frozen: false, graders: [[8004, 8004, 8004], S(8005), S(8005)] } }) },
  // Graders at 80.04, 80.04 and 80.07: 80.05, so Angka 80.1; results rounded to 1 decimal would give 80.0
  { name: 'grader results in hundredths', enters: ['an exam nilai ending in 5 hundredths'],
    build: () => one([], { magang: { frozen: false, graders: [[8004, 8004, 8004], S(8004), S(8007)] } }) },
  // A magang with the second penguji's materi empty: two results of three
  { name: 'short exam', enters: ['an exam short of a result'],
    build: () => one([], { magang: { frozen: false, graders: [[8000, 8000, 8000], S(8000), [8000, 8000, 8000, 8000, null]] } }) },
  // 1 SKS of A and 1 SKS of B-, no magang: 6.75 ÷ 2 = 3.375, on a half: 3.38
  { name: 'ipk half', enters: ['an IPK on a half'],
    build: () => one([mk(0, [at({ term: 0, scores: S(9100) })], [null, null], { sks: 1 }), mk(2, [at({ term: 0, scores: S(5000) })], [null, null], { sks: 1 })], { magang: null }) },
]

// ---- Driver ------------------------------------------------------------------------------------------------------

const ROLLBACK = Symbol('rollback')
const cap = (s: string) => defined(s[0]).toUpperCase() + s.slice(1)
const text = (s: Score) => (s === null ? null : (s / 100).toFixed(2))
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')

/** Writes the student into `tx` and answers the asked entry's id */
async function write(tx: DbOrTx, plan: Plan): Promise<string> {
  // Keys of this history alone: oracle-gaps runs copies side by side against one database
  const key = letters(6)
  // Three academic years no term holds yet (the suite leaves its last test's terms behind)
  const taken = new Set((await tx.select({ year: terms.academicYear }).from(terms)).map((t) => t.year))
  const free = Array.from({ length: 96 }, (_, i) => 2002 + i).filter((y) => !taken.has(y) && !taken.has(y + 1) && !taken.has(y + 2))
  const year = defined(free[Math.floor(Math.random() * free.length)])
  const { id: jurusanId } = firstRow(await tx.insert(jurusan).values({ code: letters(5), name: `Oracle ${key}` }).returning({ id: jurusan.id }))
  const termIds: string[] = []
  for (let r = 0; r < TERMS; r++) {
    const academicYear = year + Math.floor(r / 2)
    const kind = r % 2 ? 'genap' : 'ganjil'
    const started = r < STARTED ? new Date() : null
    termIds.push(defined((await tx.insert(terms).values({ academicYear, kind, ...usualTermDates(academicYear, kind), closedAt: started, startedAt: started }).returning({ id: terms.id }))[0]).id)
  }
  const user = async (name: string) => defined((await tx.insert(users).values({ name, email: `${randomUUID()}@oracle.test`, passwordHash: 'x', phone: '081234567890' }).returning({ id: users.id }))[0]).id
  const student = async (nim: string, levels: Level[]): Promise<string[]> => {
    const { id: studentId } = firstRow(await tx.insert(students).values({ userId: await user(`Mahasiswa ${nim}`), nim, gender: 'l', birthPlace: 'Denpasar', birthDate: '2005-07-16', totalFee: 0, paidAmount: 0 }).returning({ id: students.id }))
    const ids: string[] = []
    for (const [i, level] of levels.entries()) {
      const intakeYear = 2023 + 2 * i
      const { id } = firstRow(await tx.insert(studentProfiles).values({ studentId, jurusanId, level, intakeYear, angkatan: intakeYear % 100, previousProfileId: ids[i - 1] ?? null }).returning({ id: studentProfiles.id }))
      await firstPeriod(tx, id, studentId, { status: i < levels.length - 1 ? 'lulus' : 'in_house', startedOn: '2025-08-01' })
      ids.push(id)
    }
    return ids
  }
  // The neighbour first, so a query that loses its student filter reads the neighbour's row
  const neighbour = plan.neighbour ? (await student(`ON${key}`, ['d3']))[0] : null
  const entries = await student(`OR${key}`, plan.levels)
  const entryAt = (i: number) => defined(entries[i], `entry ${i}`)
  let kelas = 0
  const take = async (profileId: string, courseId: string, a: Omit<PlanAttempt, 'entry'>) => {
    const { id: cohortId } = firstRow(await tx.insert(cohorts).values({ jurusanId, intakeYear: 2023, label: `K${kelas++}`, currentSemester: a.semester }).returning({ id: cohorts.id }))
    const { id: offeringId } = firstRow(await tx.insert(classOfferings).values({
      termId: defined(termIds[a.term], 'term'), cohortId, courseId, semester: a.semester, sks: a.sks,
      weightKehadiran: a.weights[0], weightTugas: a.weights[1], weightSikap: a.weights[2], weightPraktik: a.weights[3], weightUjian: a.weights[4],
    }).returning({ id: classOfferings.id }))
    await tx.insert(enrollments).values({
      studentProfileId: profileId, offeringId, scoreKehadiran: text(defined(a.scores[0])), scoreTugas: text(defined(a.scores[1])), scoreSikap: text(defined(a.scores[2])), scorePraktik: text(defined(a.scores[3])), scoreUjian: text(defined(a.scores[4])),
      ...(a.left && { leftAt: new Date(), leftReason: a.left }),
    })
  }
  const kurikulum = new Map<number, string[]>()
  for (const c of plan.courses) {
    const { id: courseId } = firstRow(await tx.insert(courses).values({ code: `${key}${c.code}`, name: `Mata Kuliah ${c.code}`, nameIndonesian: c.nameIndonesian, sks: c.sks, weightKehadiran: 20, weightTugas: 10, weightSikap: 10, weightPraktik: 35, weightUjian: 25 }).returning({ id: courses.id }))
    if (neighbour) {
      // In the latest started term, a 55 and a prior 45, in semester 1 with 3 SKS of its own
      await take(neighbour, courseId, { term: STARTED - 1, semester: 1, sks: 3, weights: WEIGHTS[0], scores: [5500, 5500, 5500, 5500, 5500], left: null })
      await tx.insert(priorCourseGrades).values({ studentProfileId: neighbour, courseId, semester: 1, sks: 3, score: '45.00' })
    }
    for (const a of c.attempts) {
      await take(defined(entries[a.entry]), courseId, a)
    }
    for (const p of c.prior) await tx.insert(priorCourseGrades).values({ studentProfileId: entryAt(p.entry), courseId, semester: p.semester, sks: p.sks, score: text(p.score)! })
    if (c.kurikulum !== null) kurikulum.set(c.kurikulum, [...(kurikulum.get(c.kurikulum) ?? []), courseId])
  }
  // The asked entry's program kurikulum, of this history's own jurusan
  for (const [semester, ids] of kurikulum) {
    const { id: packageId } = firstRow(await tx.insert(curriculumPackages).values({ jurusanId, level: defined(plan.levels[plan.asked], 'asked level'), semester, createdAt: KURIKULUM_MADE }).returning({ id: curriculumPackages.id }))
    await tx.insert(curriculumPackageCourses).values(ids.map((courseId) => ({ packageId, courseId })))
  }
  const dosen = await user(`Dosen ${key}`)
  const frozen = (e: PlanExam) => (e.frozen ? Object.fromEntries([...PEMBIMBING.map((a, i) => [`weight${cap(a)}`, FROZEN.pembimbing[i]]), ...PENGUJI.map((a, i) => [`weight${cap(a)}`, FROZEN.penguji[i]])]) : {})
  const grades = (e: PlanExam, target: { exam: 'ujian_laporan'; magangId: string } | { exam: 'tugas_akhir'; tugasAkhirId: string }) => e.graders.flatMap((g, i) => {
    if (!g) return []
    const role = defined((['pembimbing', 'penguji_1', 'penguji_2'] as const)[i], 'grader role')
    const aspects = i === 0 ? PEMBIMBING : PENGUJI
    return [{ ...target, role, dosenId: target.exam === 'ujian_laporan' && i === 0 ? null : dosen, ...Object.fromEntries(aspects.map((a, j) => [`score${cap(a)}`, text(defined(g[j]))])) }]
  })
  const { id: partnerId } = firstRow(await tx.insert(partners).values({ name: `Hotel ${key}`, type: 'hotel', startDate: '2026-01-01', endDate: '2027-12-31' }).returning({ id: partners.id }))
  if (neighbour) {
    // Its magang graded 60 and its tugas akhir 70 by every grader, the tugas akhir over the frozen weights
    const magangId = await insertMagang(tx, { profileId: neighbour, supervisorId: dosen, partnerId, startedOn: '2026-01-05' })
    await tx.insert(examGrades).values(grades({ weights: DEFAULT_WEIGHTS, frozen: false, graders: [[6000, 6000, 6000], [6000, 6000, 6000, 6000, 6000], [6000, 6000, 6000, 6000, 6000]] }, { exam: 'ujian_laporan', magangId }))
    const ta: PlanExam = { weights: FROZEN, frozen: true, graders: [[7000, 7000, 7000], [7000, 7000, 7000, 7000, 7000], [7000, 7000, 7000, 7000, 7000]] }
    const { id: tugasAkhirId } = firstRow(await tx.insert(tugasAkhir).values({ studentProfileId: neighbour, ...frozen(ta) }).returning({ id: tugasAkhir.id }))
    await tx.insert(examGrades).values(grades(ta, { exam: 'tugas_akhir', tugasAkhirId }))
  }
  if (plan.magang) {
    const magangId = await insertMagang(tx, { profileId: entryAt(plan.magang.on), supervisorId: dosen, partnerId, startedOn: '2026-01-05' })
    if (plan.magang.exam.frozen) await tx.update(magang).set(frozen(plan.magang.exam)).where(eq(magang.id, magangId))
    const rows = grades(plan.magang.exam, { exam: 'ujian_laporan', magangId })
    if (rows.length) await tx.insert(examGrades).values(rows)
  }
  if (plan.ta) {
    const { id: tugasAkhirId } = firstRow(await tx.insert(tugasAkhir).values({ studentProfileId: entries[plan.asked], ...frozen(plan.ta) }).returning({ id: tugasAkhir.id }))
    const rows = grades(plan.ta, { exam: 'tugas_akhir', tugasAkhirId })
    if (rows.length) await tx.insert(examGrades).values(rows)
  }
  return entryAt(plan.asked)
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const profileId = await write(tx, plan)
      try {
        const t = await transkripOf(tx, profileId)
        // The stored codes start with the history's random 6-letter key: recorded without it, so a replay reads the same
        observe('transkrip', { ...t, notTaken: t.notTaken.map((n) => ({ ...n, code: n.code.slice(6) })) })
      } catch (error) {
        observe('transkrip', { error: String(error) })
      }
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

// ---- Laws --------------------------------------------------------------------------------------------------------

const got = (trace: ReadonlyArray<Observation>) => trace.find((o) => o.checkpoint === 'transkrip')?.value as Transkrip | { error: string } | undefined
const rowsOf = (t: unknown) => (t && typeof t === 'object' && 'rows' in t ? (t as Transkrip).rows : t)
const pick = <K extends keyof Row>(t: unknown, keys: K[]) => {
  const rows = rowsOf(t)
  return Array.isArray(rows) ? rows.map((r: Row) => Object.fromEntries(keys.map((k) => [k, r[k]]))) : rows
}
const notTakenOf = (t: unknown) => (t && typeof t === 'object' && 'notTaken' in t ? (t as Transkrip).notTaken.map(({ name, semester }) => ({ name, semester })) : t)
const fields = <K extends keyof Transkrip>(t: unknown, keys: K[]) => (t && typeof t === 'object' && 'rows' in t ? Object.fromEntries(keys.map((k) => [k, (t as Transkrip)[k]])) : t)
const withTranskrip = (trace: ReadonlyArray<Observation>, f: (t: Transkrip) => Transkrip) => trace.map((o) => (o.checkpoint === 'transkrip' ? { ...o, value: f(o.value as Transkrip) } : o))

const histories = { arbitrary: history, states: [...STATES], runs: 60, fixedSeeds: [1], bases: 1, constructed }
const AUTHORITY = 'Decision by dharmawipraja (GitHub dharmawipraja), 2026-12-11, approving laws 1-5 ("the 0 wins" over a prior grade), then the clauses from the code\'s documented rules'
const LIMITS = 'Terms of three academic years, the last not started; up to four mata kuliah of up to three attempts; one magang at most; a magang carried from D2 to D3 not generated; the newest-row tiebreak never decides; course codes of capitals and digits; exam weights the defaults or one frozen set.'
const ROWS = 'the rows'
const MISSING = 'missing and failed'
const ROW = 'each row'
const TOTALS = 'the totals'
const NILAI = 'the nilai'

oracleProperty<History, Expected, Plan>({
  id: 'transkrip.rows',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/letter-grade.ts'],
  law: {
    statement: 'For every student, each mata kuliah of the asked entry and the entries it continued from appears at most once, with the final of the attempt that counts or, when that attempt has no final, the latest entry\'s nilai sebelum sistem; then the magang, then a D3\'s tugas akhir; mata kuliah by semester, then code. The attempt that counts: of the rows in a started semester not left for a move, removal or cancellation, the latest semester, then the later entry; a row with no nilai at all does not replace when another passed. A later entry\'s classes, and a magang of another entry, never count.',
    authority: `${AUTHORITY}; ARCHITECTURE.md §4; spec 2026-12-06-template-spi §2. Started semesters only, rows left for a move, removal or cancellation, and a later entry's classes (latestCourseNilai: D9, D10, D13); a magang of another entry (latest_magang).`,
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('rows', ROWS, pick(got(trace), ['source', 'name', 'nameIndonesian']), pick(e, ['source', 'name', 'nameIndonesian']), 'another line, or another order') ?? pass,
  calibrations: [{
    name: 'the prior 85 shown over a class 0', law: ROWS, history: { constructed: 'class 0 over a prior 85' },
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, rows: [{ no: 1, nameIndonesian: null, name: 'Mata Kuliah MK1', kredit: 2, angka: 85, letter: 'B+', kn: 7, source: 'sebelum_sistem' }] })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'transkrip.missing',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/letter-grade.ts'],
  law: {
    statement: 'For every student, `missing` counts each nilai not there yet (a counted class row with no final and no prior grade, a course of the entry\'s kurikulum in a semester its chain attended no class in with no row or prior grade of its own, which `notTaken` names by semester then code, an exam with no average or no exam at all) and `failed` each nilai of 0, a class 0 over a prior grade too; neither is a row or in the totals.',
    authority: `${AUTHORITY}; the kurikulum clause by decision of dharmawipraja, 2026-12-13 (SAK-70); ARCHITECTURE.md §4.`,
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('counts', MISSING, fields(got(trace), ['missing', 'failed']), fields(e, ['missing', 'failed']), 'another missing or failed count')
    ?? differs('not taken', MISSING, notTakenOf(got(trace)), e.notTaken, 'other kurikulum mata kuliah named as never taken here') ?? pass,
  calibrations: [{
    name: 'a class 0 over a prior grade not failed', law: MISSING, history: { constructed: 'class 0 over a prior 85' },
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, failed: 0 })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'transkrip.row',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/letter-grade.ts'],
  law: {
    statement: 'For every row, Kredit is the class\'s SKS (the course\'s when the class has none), the prior grade\'s own, 600 or 900 for the magang, 4 for the tugas akhir; Huruf and points are A 4 from 91, A- 3.75 from 88, B+ 3.5 from 85, B 3 from 80, else B- 2.75, read from the Angka; K.N is Kredit × points; No counts from 1.',
    authority: `${AUTHORITY}; spec 2026-12-06-template-spi §2; ARCHITECTURE.md §4. The course's SKS when the class has none (latestCourseNilai).`,
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('row numbers', ROW, pick(got(trace), ['no', 'kredit', 'letter', 'kn']), pick(e, ['no', 'kredit', 'letter', 'kn']), 'a row with another No, Kredit, Huruf or K.N') ?? pass,
  calibrations: [{
    name: '87.95 read as B+', law: ROW, history: { constructed: 'two entries' },
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, rows: t.rows.map((r) => (r.angka === 88 ? { ...r, letter: 'B+', kn: r.kredit * 3.5 } : r)) })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'transkrip.totals',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/letter-grade.ts'],
  law: {
    statement: 'For every student, TOTAL is ΣKredit and ΣK.N of the rows, and IPK is ΣK.N ÷ ΣKredit rounded half-up to 2 decimals, empty with no rows.',
    authority: `${AUTHORITY}; ARCHITECTURE.md §4.`,
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('totals', TOTALS, fields(got(trace), ['totalKredit', 'totalKn', 'ipk']), fields(e, ['totalKredit', 'totalKn', 'ipk']), 'another TOTAL or IPK') ?? pass,
  calibrations: [{
    name: 'an IPK of 3.375 rounded down', law: TOTALS, history: { constructed: 'ipk half' },
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, ipk: 3.37 })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'transkrip.nilai',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/letter-grade.ts'],
  law: {
    statement: 'For every row, Angka is its nilai rounded half-up to 1 decimal: a final is the weighted mean of the class\'s components rounded to 2 decimals, empty while a component with weight above 0 is empty; an exam\'s nilai is the mean of its three graders\' results (each Σ score × weight ÷ 100 rounded to 2 decimals, over the exam\'s frozen weights or the defaults), rounded to 2 decimals, empty unless all three have one.',
    authority: `${AUTHORITY}; spec D3; ARCHITECTURE.md §4 (the exams). The exam's frozen weights (examAverageSql); Angka checked here, not under law 3.`,
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('angka', NILAI, pick(got(trace), ['source', 'angka']), pick(e, ['source', 'angka']), 'a row with another Angka') ?? pass,
  calibrations: [{
    name: 'the tugas akhir over the default weights', law: NILAI, history: { constructed: 'two entries' },
    // Frozen weights: 82.5, 85 and 80.5, so 82.67; the default ones give 81, 85 and 80, so 82
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, rows: t.rows.map((r) => (r.source === 'tugas_akhir' ? { ...r, angka: 82 } : r)) })),
  }],
})

// ---- Not found ---------------------------------------------------------------------------------------------------

type Unknown = { beside: boolean }
const NOT_FOUND = 'not found'
oracleProperty<Unknown, unknown, Unknown>({
  id: 'transkrip.notFound',
  owns: ['src/modules/students/transkrip.ts#transkripOf'],
  law: {
    statement: 'For every id that names no entry, transkripOf refuses with 404 STUDENT_NOT_FOUND.',
    authority: 'Decision by dharmawipraja (GitHub dharmawipraja), 2026-12-11 (law 6); the route\'s 404 response.',
    limits: 'A random id, alone or beside a student.',
  },
  histories: { enumerated: [{ beside: false }, { beside: true }] },
  label: (h) => (h.beside ? 'beside a student' : 'alone'),
  model: () => ({ status: 404, code: 'STUDENT_NOT_FOUND' }),
  driver: async (h, observe) => {
    try {
      await db.transaction(async (tx) => {
        if (h.beside) await write(tx, resolve(constructed.find((c) => c.name === 'retakes')!.build()))
        try {
          const t = await transkripOf(tx, randomUUID())
          observe('refusal', { returned: t })
        } catch (error) {
          const e = error as { status?: unknown; code?: unknown }
          observe('refusal', { status: e.status, code: e.code })
        }
        throw ROLLBACK
      })
    } catch (error) {
      if (error !== ROLLBACK) throw error
    }
  },
  check: (_h, trace, e): Verdict => differs('refusal', NOT_FOUND, trace.find((o) => o.checkpoint === 'refusal')?.value, e, 'another answer for an unknown entry') ?? pass,
  calibrations: [{
    name: 'a crash, not a 404', law: NOT_FOUND, history: { enumerated: 0 },
    corrupt: (trace) => trace.map((o) => (o.checkpoint === 'refusal' ? { ...o, value: { status: undefined, code: undefined } } : o)),
  }],
})

// ---- The schema --------------------------------------------------------------------------------------------------

const SCHEMA = 'the schema'
/** The transkrip as the published schema reads it strictly: unknown keys refused, not dropped */
function strictly(t: unknown): unknown {
  try {
    // The published schema as it stands, strict at the top; then each row strict on its own
    const top = TranskripSchema.strict().safeParse(t)
    if (!top.success) return { refused: top.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`) }
    const rows = z.array(TranskripRowSchema.strict()).safeParse((t as Transkrip).rows)
    return rows.success ? top.data : { refused: rows.error.issues.map((i) => `rows.${i.path.join('.')}: ${i.code}`) }
  } catch (error) {
    return { refused: String(error) }
  }
}
oracleProperty<History, Expected, Plan>({
  id: 'transkrip.schema',
  owns: ['src/modules/students/transkrip.ts#transkripOf', 'src/modules/students/transkrip.ts#Transkrip', 'src/modules/students/transkrip.ts#TranskripRow'],
  law: {
    statement: 'For every student, what transkripOf returns passes a strict parse through the published Transkrip schema unchanged.',
    authority: 'Decision by dharmawipraja (GitHub dharmawipraja), 2026-12-11 (law 7); ARCHITECTURE.md: the web\'s types are generated from openapi.json (gen:api).',
    limits: LIMITS,
  },
  histories, resolve, model: expectedTranskrip, reached: states, driver,
  check: (_p, trace): Verdict => {
    const t = got(trace)
    return differs('schema', SCHEMA, strictly(t), t, 'a field the schema refuses, drops or lacks') ?? pass
  },
  calibrations: [{
    name: 'a row field the schema lacks', law: SCHEMA, history: { constructed: 'two entries' },
    corrupt: (trace) => withTranskrip(trace, (t) => ({ ...t, rows: t.rows.map((r) => ({ ...r, code: 'MK1' })) })),
  }],
})
