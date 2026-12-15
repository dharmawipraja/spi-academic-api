/*
This oracle owns Luluskan: which program entries a press makes Lulus, what it names for each one it skips, what a Lulus
writes, and the three reads that say the same thing elsewhere (the student page's kurikulum and mata kuliah lists, and
the Magang page's Nilai state). It owns `luluskanIn` (src/modules/magang/laporan.ts) with its checks, and the kurikulum
and mata kuliah checks and `nilaiStateSql` they share.

```ts
await luluskanIn(tx, { ids }, actor, '2026-09-01')
// → each entry changed or skipped once; Lulus exactly when every check passes, else the first that fails, named
// → a second press skips every entry the first made Lulus: BUKAN_IN_HOUSE, "Sudah Lulus"
// → a Lulus joins the open gelombang when its final document came in on or before Pendaftaran tutup, else none
await missingKurikulumSemesters(tx, id) // → the kurikulum semesters with no class the chain attended, nor a nilai sebelum sistem
await courseGaps(tx, id) // → each mata kuliah whose latest final is missing (no nilai sebelum sistem) or 0
nilaiStateSql // → lulus exactly when every check but biaya kuliah passes; gagal on a 0; belum otherwise
```

Why does a D2 student who failed X in semester 1 and passed it again in a D1 kelas's semester 2 still count as having
attended semester 1? Because a semester is attended by any class the chain sat in and didn't leave, in a semester that
started, not only by the attempt of a mata kuliah that counts for its nilai.

Three parts decide it. The attended classes: every class row of the entry and the entries it continued from, in a
started semester, not left for a move, a removal (Keluarkan) or a cancelled class (left for a status still attends;
owner, 2026-12-13, SAK-106). The counted attempt: per mata kuliah, the
latest of those rows, a row with no nilai at all not replacing when another passed. The cover: a nilai sebelum sistem
covers its semester for the kurikulum, and covers a counted attempt with no final yet; a final of 0 still fails.

The laws:
1. For every list of entries, each found is changed or skipped exactly once (an id that names none is left out). It is
   made Lulus exactly when every check passes; otherwise it is skipped with the first that fails, in this order: its
   status (Magang, Lulus, Naik program, Cuti, Keluar), a counted magang back from Kembali (its own, or the D2 entry's for
   the D3 that continued it), the laporan, the nilai ujian laporan magang (missing, then 0), for a D3 the tugas akhir,
   its nilai, the kurikulum, the mata kuliah, biaya kuliah lunas (kasir's Total bayar paid; with none at kasir, the
   entry's own tick Lunas, dikonfirmasi keuangan, owner 2026-12-13, SAK-111). The skip names the student and what is missing:
   which step or nilai (by its name), the dosen done, the average, the semesters, the first five mata kuliah with their
   final and how many more, the sisa. Pressing again skips every new Lulus as Sudah Lulus and nothing else changes.
2. The kurikulum: the semesters of the entry's kurikulum that hold a mata kuliah, from 1, that no attended class and no
   nilai sebelum sistem of the chain covers. A chain from before the system (its first entry came from a program
   elsewhere, or its intake began before the first semester run here, or none has run) counts from its first attended
   semester, and none with no attended class. Each history's kurikulum is made before any of its terms starts, so a
   semester filled after the chain went past it (not owed, SAK-94) never comes up here: test/luluskan-struktur.test.ts
   covers that one.
3. The mata kuliah: each one whose counted attempt has no final and no nilai sebelum sistem, or a final of 0.
4. The Nilai state of an In house entry back from Kembali: gagal when a nilai is 0, else belum while one is missing or a
   kurikulum semester is, else lulus; none for anyone else.
5. A Lulus is Lulus from the given day, its wisuda record says luluskan, and one student.lulus audit row by the actor
   names it; a skipped entry keeps its status and gets neither.
6. A Lulus entry's transkrip has no nilai missing or failed, but for kurikulum mata kuliah never taken here, which wait for
   their nilai sebelum sistem (amended by dharmawipraja, 2026-12-13, SAK-70: Luluskan stays as ruling R2 says).
7. A Lulus joins the open gelombang exactly when its final document's day (the laporan's, a D3's tugas akhir's, even when
   the D3 continued a D2 on its laporan) is on or before its Pendaftaran tutup, else none; the audit row names the same.

How the oracle knows. Each history is up to three students in one jurusan with one kurikulum per program, over six
terms of three academic years, each run by Mulai, closed by a later Mulai without running, or not started. A student is
one entry or two (D1 then D2 or D3, D2 then D3), with a status, a magang, the three dosen of each exam, the fee, a tick per entry, class
rows and nilai sebelum sistem; beside them a closed gelombang, and an open one until a day around the final days, or
none. The driver writes them in a transaction, reads the three lists, presses Luluskan twice, reads what was written,
and rolls back. The model reads the plan alone. The facts of a skip message are read from it by name and number; the
rest of its wording is free.

Limits. One magang at most per student, and one tugas akhir, each with one final day. The terms are 2002 to 2004, the
intakes 2001 to 2004. Kasir's figures (the copy decides here) and the locks against other writers (test/races.test.ts)
are outside this oracle. The newest-row tiebreak within one term and entry never decides.
*/
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { auditLogs } from '../audit/schema.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../curriculum/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../graduation/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { classOfferings, enrollments } from '../offerings/schema.ts'
import { courseGaps, missingKurikulumSemesters } from '../offerings/nilai-math.ts'
import { partners } from '../partners/schema.ts'
import { firstPeriod } from '../students/periods.ts'
import { currentPeriods, priorCourseGrades, studentProfiles, students } from '../students/schema.ts'
import { transkripOf } from '../students/transkrip.ts'
import { terms } from '../terms/schema.ts'
import { usualTermDates } from '../terms/service.ts'
import { luluskanIn } from './laporan.ts'
import { examGrades, latestMagang, magang, tugasAkhir } from './schema.ts'
import { insertMagang } from './service.ts'
import { nilaiStateSql } from './state.ts'
import { firstRow } from '../../lib/rows.ts'
import { defined } from '../../lib/test-support.ts'

// Before any term starts, whatever the clocks of Node and Postgres say: a semester filled after the chain went past it
// is not owed (SAK-94), and no history here has one
const KURIKULUM_MADE = new Date('2000-01-01T00:00:00Z')

// ---- Histories --------------------------------------------------------------------------------------------------

const LEVELS = ['d1', 'd2', 'd3'] as const
type Level = (typeof LEVELS)[number]
// The kuliah semesters of each program (SPI's structure, 2026-12-01): the kurikulum holds mata kuliah only there
const KULIAH: Record<Level, readonly number[]> = { d1: [1], d2: [1, 2], d3: [1, 2, 5] }
const CHAINS: readonly (readonly Level[])[] = [['d1'], ['d2'], ['d3'], ['d1', 'd2'], ['d1', 'd3'], ['d2', 'd3']]
const STATUSES = ['in_house', 'training', 'lulus', 'cuti', 'keluar'] as const
type Status = (typeof STATUSES)[number] | 'naik_program'
const LABELS: Record<Status, string> = { in_house: 'In house', training: 'Magang', lulus: 'Lulus', cuti: 'Cuti', keluar: 'Keluar', naik_program: 'Naik program' }
// A term by rank (2002 ganjil, 2002 genap, … 2004 genap): not started, run by Mulai (started_at), or closed by a later
// Mulai without running (closed_at alone; the previous release's started terms look the same, so its rows count)
const TERM_STATES = ['none', 'run', 'closed'] as const
type TermState = (typeof TERM_STATES)[number]
const FIRST_YEAR = 2002
const COURSES = 8
const LETTER = 'ABCDEFGH'
// A score in hundredths, for a grader's every aspect or a class row's every component: absent (no grader row / no nilai
// at all), partial (one aspect or component only: no result, no final, but some nilai), 0, 0.01, 55, 80
const SCORES = [null, 'partial', 0, 1, 5500, 8000] as const
type Score = (typeof SCORES)[number]
// The fee: total and paid in rupiah (null: not filled in kasir), lunas, owing 1.500.000, paid over the total
const FEES = [[null, null], [2_500_000, 2_500_000], [2_500_000, 1_000_000], [1_000_000, 1_500_000]] as const
const SINCE = '2025-08-01'
const TODAY = '2026-09-01'
// The final document's day (latest_magang.final_received_on): the laporan's, a D3's tugas akhir's
const LAPORAN_ON = '2026-03-02'
const TUGAS_AKHIR_ON = '2026-07-01'
// The open gelombang's Pendaftaran tutup, or none open: the day before each final document's day, and on it
const ROUNDS = [null, '2026-03-01', LAPORAN_ON, '2026-06-30', TUGAS_AKHIR_ON] as const

const often = <T>(value: T, rest: fc.Arbitrary<T>, weight = 4) => fc.oneof({ weight, arbitrary: fc.constant(value) }, { weight: 1, arbitrary: rest })
const score = often(5, fc.integer({ min: 0, max: 4 }), 3)
const graders = fc.tuple(score, score, score)
const row = fc.record({
  course: fc.integer({ min: 0, max: COURSES - 1 }), entry: fc.integer({ min: 0, max: 1 }), term: fc.integer({ min: 0, max: 5 }),
  semester: fc.constantFrom(1, 2, 5), nilai: score, left: often(0, fc.integer({ min: 1, max: 4 }), 5),
})
const prior = fc.record({ course: fc.integer({ min: 0, max: COURSES - 1 }), entry: fc.integer({ min: 0, max: 1 }), semester: fc.integer({ min: 0, max: 2 }), score: fc.constantFrom(5500, 8000) })
const student = fc.record({
  chain: fc.integer({ min: 0, max: CHAINS.length - 1 }), cameFrom: fc.boolean(), intake: fc.integer({ min: 0, max: 3 }), nonReguler: fc.boolean(),
  status: often(0, fc.integer({ min: 1, max: STATUSES.length - 1 }), 6), askEarlier: often(false, fc.constant(true), 5),
  // 0 none, 1 Berhenti, 2 Kembali, 3 Kembali with the laporan, 4 Kembali with the laporan on the earlier entry
  magang: often(3, fc.integer({ min: 0, max: 4 }), 5), ujian: graders,
  // 0 no tugas akhir, 1 a row with a dosen picked and no document, 2 the document with its graders
  ta: often(2, fc.integer({ min: 0, max: 1 })), taGraders: graders,
  fee: often(1, fc.integer({ min: 0, max: FEES.length - 1 })),
  // Lunas, dikonfirmasi keuangan (SAK-111): which entries are ticked, a bit per entry (1 the first, 2 the second)
  tick: often(0, fc.integer({ min: 1, max: 3 }), 3),
  // A passed class of every kurikulum mata kuliah the chain has no live row of: most students near Lulus
  fill: often(true, fc.constant(false), 3),
  rows: fc.array(row, { maxLength: 7 }), priors: fc.array(prior, { maxLength: 2 }),
})
const pkg = fc.array(fc.integer({ min: 0, max: COURSES - 1 }), { maxLength: 2 })
const history = fc.record({
  terms: fc.tuple(...Array.from({ length: 6 }, () => often(1, fc.integer({ min: 0, max: 2 })))),
  kurikulum: fc.record({ d1: fc.tuple(pkg), d2: fc.tuple(pkg, pkg), d3: fc.tuple(pkg, pkg, pkg) }),
  students: fc.array(student, { minLength: 1, maxLength: 3 }),
  // 0 the students' entries, 1 and an id that names none, 2 that id alone
  target: often(0, fc.integer({ min: 1, max: 2 }), 3),
  round: fc.integer({ min: 0, max: ROUNDS.length - 1 }),
})

type StudentH = { chain: number; cameFrom: boolean; intake: number; nonReguler: boolean; status: number; askEarlier: boolean; magang: number; ujian: number[]; ta: number; taGraders: number[]; fee: number; tick: number; fill: boolean
  rows: { course: number; entry: number; term: number; semester: number; nilai: number; left: number }[]; priors: { course: number; entry: number; semester: number; score: number }[] }
type History = { terms: number[]; kurikulum: { d1: number[][]; d2: number[][]; d3: number[][] }; students: StudentH[]; target: number; round: number }

// ---- Plan: the students as stored ----------------------------------------------------------------------------------

type Row = { course: number; entry: number; term: number; semester: number; nilai: Score; left: null | 'status' | 'moved' | 'removed' | 'cancelled' }
type Magang = { on: number; end: null | 'kembali' | 'berhenti'; laporan: boolean }
type Student = {
  levels: Level[]; cameFrom: Level | null; intakeYear: number; nonReguler: boolean; status: (typeof STATUSES)[number]; target: number
  magang: Magang | null; ujian: Score[]; ta: null | 'row' | Score[]; fee: readonly [number | null, number | null]; ticked: boolean[]
  rows: Row[]; priors: { course: number; entry: number; semester: number; score: number }[]
}
type Plan = { terms: TermState[]; kurikulum: Record<Level, Map<number, number[]>>; students: Student[]; found: boolean; unknown: boolean; round: string | null }

function resolve(h: History): Plan {
  const termStates = h.terms.map((t) => defined(TERM_STATES[t], 'term state'))
  const firstRun = Math.max(0, termStates.indexOf('run'))
  const kurikulum = Object.fromEntries(LEVELS.map((l) => [l, new Map(KULIAH[l].map((s, i) => [s, [...new Set(h.kurikulum[l][i])]]))])) as Plan['kurikulum']
  const score = (i: number) => defined(SCORES[i], 'score')
  const plannedStudents = h.students.map((s): Student => {
    const levels = [...defined(CHAINS[s.chain], 'chain')]
    const last = levels.length - 1
    const lastLevel = defined(levels[last], 'level')
    const status = defined(STATUSES[s.status], 'status')
    // A magang the status allows: Training runs its own; Lulus came back with the laporan; Cuti and Keluar stopped one
    const magang: Magang | null = status === 'training' ? { on: last, end: null, laporan: false }
      : status === 'lulus' ? { on: last, end: 'kembali', laporan: true }
        : status !== 'in_house' ? (s.magang ? { on: last, end: 'berhenti', laporan: false } : null)
          : [null, { on: last, end: 'berhenti', laporan: false }, { on: last, end: 'kembali', laporan: false }, { on: last, end: 'kembali', laporan: true }, { on: 0, end: 'kembali', laporan: true }][s.magang] as Magang | null
    // One live row (not left, or left for a status) per entry, term and course (enrollments_one_course_per_term); a term
    // never started takes no nilai
    const live = new Set<string>()
    const rows: Row[] = []
    const add = (r: Row) => {
      if (r.left === null || r.left === 'status') {
        if (live.has(`${r.entry}:${r.term}:${r.course}`)) return
        live.add(`${r.entry}:${r.term}:${r.course}`)
      }
      rows.push(termStates[r.term] === 'none' ? { ...r, nilai: null } : r)
    }
    for (const r of s.rows) add({ course: r.course, entry: r.entry % levels.length, term: r.term, semester: r.semester, nilai: score(r.nilai), left: defined(([null, 'status', 'moved', 'removed', 'cancelled'] as const)[r.left], 'left') })
    if (s.fill) {
      for (const [semester, cs] of kurikulum[lastLevel]) for (const course of cs) {
        if (!rows.some((r) => r.course === course && (r.left === null || r.left === 'status'))) add({ course, entry: last, term: firstRun, semester, nilai: 8000, left: null })
      }
    }
    // One nilai sebelum sistem per entry and course, in a kuliah semester of its program (the import's rules)
    const priors = s.priors.map((p) => {
      const kuliah = KULIAH[defined(levels[p.entry % levels.length], 'level')]
      return { course: p.course, entry: p.entry % levels.length, semester: defined(kuliah[p.semester % kuliah.length], 'semester'), score: p.score }
    })
      .filter((p, i, all) => all.findIndex((q) => q.entry === p.entry && q.course === p.course) === i)
    return {
      levels, cameFrom: levels.length === 1 && levels[0] !== 'd1' && s.cameFrom ? 'd1' : null, intakeYear: 2001 + s.intake, nonReguler: s.nonReguler, status,
      target: s.askEarlier && levels.length === 2 ? 0 : last, magang, ujian: s.ujian.map(score),
      ta: lastLevel !== 'd3' || s.ta === 0 ? null : s.ta === 1 ? 'row' : s.taGraders.map(score),
      fee: defined(FEES[s.fee], 'fee'), ticked: levels.map((_, k) => ((s.tick >> k) & 1) === 1), rows, priors,
    }
  })
  return { terms: termStates, kurikulum, students: plannedStudents, found: h.target !== 2, unknown: h.target !== 0, round: defined(ROUNDS[h.round], 'round') }
}

// ---- Model --------------------------------------------------------------------------------------------------------

const half = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d)) // n ÷ d rounded half-up, n ≥ 0
const label = (i: number) => `S${i}`
const code = (c: number) => `MK${LETTER[c]}`
/** A grader's result or a class row's final, in hundredths: every aspect or component holds the same score */
const valueOf = (s: Score): number | null => (typeof s === 'number' ? s : null)

/** An exam's three graders: how many have a result, and their average once all three do (examAverageSql) */
function exam(gs: Score[]): { done: number; average: number | null } {
  const results = gs.map(valueOf)
  const done = results.filter((r) => r !== null).length
  return { done, average: done === 3 ? half(results.reduce((t: number, r) => t + r!, 0), 3) : null }
}

/** The counted magang of entry `which`: its own, or the D2 entry's for the D3 that continued it with none of its own */
function countedMagang(st: Student, which: number): Magang | null {
  if (st.magang?.on === which) return st.magang
  const carried = which === 1 && st.levels[0] === 'd2' && st.levels[1] === 'd3' && st.magang?.on === 0
  return carried ? st.magang : null
}

/** The attended classes, the counted attempt per mata kuliah, and what the kurikulum and mata kuliah checks name */
function standing(plan: Plan, st: Student, which: number) {
  // Attended: the chain's rows in a started semester (run, or closed) not left for a move, a removal or a cancelled class
  // (left for a status still attends; owner, 2026-12-13, SAK-106)
  const attended = st.rows.filter((r) => r.entry <= which && plan.terms[r.term] !== 'none' && (r.left === null || r.left === 'status'))
  const counted = new Map<number, Row>()
  for (const course of new Set(attended.map((r) => r.course))) {
    const rs = attended.filter((r) => r.course === course)
    // A row with no nilai at all doesn't replace when another passed (R6 timing); then the latest term, then the later entry
    const pool = rs.some((r) => (valueOf(r.nilai) ?? 0) > 0) ? rs.filter((r) => r.nilai !== null) : rs
    counted.set(course, pool.reduce((b, r) => (r.term > b.term || (r.term === b.term && r.entry > b.entry) ? r : b)))
  }
  const priors = st.priors.filter((p) => p.entry <= which)
  type Gap = { code: string; name: string; final: number | null }
  const gaps = [...counted].flatMap(([course, r]): Gap[] => {
    const final = valueOf(r.nilai)
    if (final === null) return priors.some((p) => p.course === course) ? [] : [{ code: code(course), name: `Mata Kuliah ${LETTER[course]}`, final: null }]
    return final <= 0 ? [{ code: code(course), name: `Mata Kuliah ${LETTER[course]}`, final: final / 100 }] : []
  }).sort((a, b) => (a.code < b.code ? -1 : 1))
  // Before the system: the first entry came from elsewhere, or its intake began before the first term run (Reguler in
  // the Ganjil of its year, Non-reguler in the Genap), or none has run (owner ruling R2, revised 2026-12-02)
  const firstRun = plan.terms.indexOf('run')
  const intake = (st.intakeYear - FIRST_YEAR) * 2 + (st.nonReguler ? 1 : 0)
  const before = st.cameFrom !== null || firstRun < 0 || intake < firstRun
  const start = before ? Math.min(...attended.map((r) => r.semester)) : 1
  const covered = new Set([...attended.map((r) => r.semester), ...priors.map((p) => p.semester)])
  const kurikulum = [...plan.kurikulum[defined(st.levels[which], 'level')]].filter(([s, cs]) => cs.length && s >= start && !covered.has(s)).map(([s]) => s).sort((a, b) => a - b)
  return { attended, counted, priors, gaps, kurikulum, before }
}

type Facts = { subject: string; labels: string[]; tokens: string[] }
type Outcome = { lulus: true } | { lulus: false; nim: string; name: string; reason: string; facts: Facts }

const rupiah = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const skip = (i: number, reason: string, subject: string, tokens: string[] = [], labels: string[] = []): Outcome =>
  ({ lulus: false, nim: `L${i}`, name: ` Mahasiswa ${i}`, reason, facts: { subject, labels, tokens } })

/** Law 1: the first check that fails, with what it names, or Lulus */
function decision(plan: Plan, i: number, which: number): Outcome {
  const st = defined(plan.students[i])
  const status: Status = which < st.levels.length - 1 ? 'naik_program' : st.status
  if (status === 'training') return skip(i, 'LAPORAN_BELUM_ADA', 'magang berjalan')
  if (status !== 'in_house') return skip(i, 'BUKAN_IN_HOUSE', 'status', [], [LABELS[status]])
  const m = countedMagang(st, which)
  if (m?.end !== 'kembali') return skip(i, 'LAPORAN_BELUM_ADA', 'magang belum selesai')
  if (!m.laporan) return skip(i, 'LAPORAN_BELUM_ADA', 'laporan')
  const ujian = exam(st.ujian)
  if (ujian.average === null) return skip(i, 'NILAI_BELUM_ADA', 'ujian', [String(ujian.done), '3'])
  if (ujian.average <= 0) return skip(i, 'NILAI_TIDAK_LULUS', 'ujian', [String(ujian.average / 100)])
  if (st.levels[which] === 'd3') {
    if (!Array.isArray(st.ta)) return skip(i, 'TUGAS_AKHIR_BELUM_ADA', 'tugas akhir')
    const ta = exam(st.ta)
    if (ta.average === null) return skip(i, 'NILAI_BELUM_ADA', 'tugas akhir', [String(ta.done), '3'])
    if (ta.average <= 0) return skip(i, 'NILAI_TIDAK_LULUS', 'tugas akhir', [String(ta.average / 100)])
  }
  const s = standing(plan, st, which)
  if (s.kurikulum.length) return skip(i, 'KURIKULUM_BELUM_SELESAI', 'kurikulum', [...s.kurikulum.map(String), defined(st.levels[which]).toUpperCase(), JUR])
  if (s.gaps.length) {
    const named = s.gaps.slice(0, 5).flatMap((g) => (g.final === null ? [JUR + g.code] : [JUR + g.code, String(g.final)]))
    return skip(i, 'NILAI_MATA_KULIAH', 'mata kuliah', s.gaps.length > 5 ? [...named, String(s.gaps.length - 5)] : named)
  }
  const [total, paid] = st.fee
  // With no Total bayar at kasir the entry's own tick decides (SAK-111); with one, kasir's figures do
  if (total === null || paid === null) return st.ticked[which] ? { lulus: true } : skip(i, 'BIAYA_KULIAH_BELUM_LUNAS', 'biaya')
  if (total - paid > 0) return skip(i, 'BIAYA_KULIAH_BELUM_LUNAS', 'biaya', [rupiah(total - paid)])
  return { lulus: true }
}

/** Law 4: the Nilai state Luluskan's nilai checks give, for an In house entry back from Kembali */
function nilaiState(plan: Plan, i: number, which: number): string | null {
  const st = defined(plan.students[i])
  const m = countedMagang(st, which)
  if (which < st.levels.length - 1 || st.status !== 'in_house' || m?.end !== 'kembali') return null
  const ujian = m.laporan ? exam(st.ujian).average : null
  const d3 = st.levels[which] === 'd3'
  const ta = Array.isArray(st.ta) ? exam(st.ta).average : null
  const s = standing(plan, st, which)
  if ((ujian !== null && ujian <= 0) || (d3 && ta !== null && ta <= 0) || s.gaps.some((g) => g.final === 0)) return 'gagal'
  if (ujian === null || (d3 && ta === null) || s.kurikulum.length || s.gaps.some((g) => g.final === null)) return 'belum'
  return 'lulus'
}

type Press = { changed: number; entries: { who: string; outcome: Outcome }[] }
type Written = { status: string; since: string | null; via: string | null; audits: unknown[] }
// The gelombang an entry's wisuda entry and its student.lulus audit rows name: the open one, or none
type Joined = { entry: 'open' | null; audit: ('open' | null)[] }
type Expected = {
  lists: Record<string, { kurikulum: number[]; gaps: { code: string; name: string; final: number | null }[]; state: string | null }>
  first: Press; second: Press; written: Record<string, Written>; lulus: string[]; gelombang: Record<string, Joined>
}

const targetsOf = (plan: Plan) => (plan.found ? plan.students.map((s, i) => ({ who: label(i), i, which: s.target })) : [])
const finalOn = (st: Student, which: number) => (st.levels[which] === 'd3' ? TUGAS_AKHIR_ON : LAPORAN_ON)

function expected(plan: Plan): Expected {
  const ts = targetsOf(plan)
  const first = ts.map((t) => ({ who: t.who, outcome: decision(plan, t.i, t.which) }))
  const lulus = first.filter((e) => e.outcome.lulus).map((e) => e.who)
  const press = (entries: Press['entries']): Press => ({ changed: entries.filter((e) => e.outcome.lulus).length, entries })
  return {
    lists: Object.fromEntries(ts.map((t) => {
      const s = standing(plan, defined(plan.students[t.i]), t.which)
      return [t.who, { kurikulum: s.kurikulum, gaps: s.gaps, state: nilaiState(plan, t.i, t.which) }]
    })),
    first: press(first),
    // Nothing else changed, so each skip stands; a new Lulus is now Lulus (laporan.ts: "Sudah Lulus")
    second: press(first.map((e, k) => (e.outcome.lulus ? { who: e.who, outcome: skip(defined(ts[k]).i, 'BUKAN_IN_HOUSE', 'status', [], ['Lulus']) } : e))),
    written: Object.fromEntries(ts.map((t) => {
      const st = defined(plan.students[t.i])
      const status = t.which < st.levels.length - 1 ? 'naik_program' : st.status
      return [t.who, lulus.includes(t.who)
        ? { status: 'lulus', since: TODAY, via: 'luluskan', audits: [{ byActor: true, before: { status, statusSince: SINCE }, after: { status: 'lulus', statusSince: TODAY, via: 'luluskan' } }] }
        : { status, since: SINCE, via: null, audits: [] }]
    })),
    lulus,
    // Law 7: the open gelombang when the final document came in on or before its Pendaftaran tutup, else none
    gelombang: Object.fromEntries(ts.filter((t) => lulus.includes(t.who)).map((t) => {
      const joins = plan.round !== null && finalOn(defined(plan.students[t.i]), t.which) <= plan.round ? 'open' : null
      return [t.who, { entry: joins, audit: [joins] }]
    })),
  }
}

// ---- States ---------------------------------------------------------------------------------------------------------

const STATES = [
  'several students', 'an id that names none', 'nothing found', 'made Lulus', 'a D3 made Lulus', 'Lulus on a carried magang',
  'still on magang', 'already Lulus', 'the earlier entry asked', 'away', 'magang not finished', 'a magang of the earlier entry not carried',
  'no laporan', 'ujian incomplete', 'ujian 0', 'ujian just above 0', 'no tugas akhir document', 'tugas akhir incomplete', 'tugas akhir 0',
  'a kurikulum semester missing', 'mata kuliah to finish', 'exactly five mata kuliah', 'more than five mata kuliah', 'biaya owed', 'biaya not filled', 'paid over the total', 'lunas by the tick', 'a tick under a Total bayar not paid', 'a tick on the other entry',
  'a retake in another semester', 'before the system by intake', 'before the system by came from', 'no term run yet', 'the first run a genap',
  'a term closed without running', 'the count starts at a class that does not count', 'a nilai sebelum sistem covers a semester',
  'an empty kurikulum semester', 'before the system with no class', 'a moved class attends nothing', 'a removed or cancelled class attends nothing', 'a class in a term not started',
  'a later entry\'s class left out', 'a nilai sebelum sistem covers a missing final', 'a 0 over a nilai sebelum sistem',
  'an empty row after a pass', 'some nilai after a pass', 'nilai state gagal', 'nilai state belum', 'nilai state lulus', 'no nilai state',
  'joins the open gelombang', 'joins on its Pendaftaran tutup', 'waits: the final day after Pendaftaran tutup', 'a D3 waits though its laporan came in before Pendaftaran tutup',
  'Lulus with no gelombang open',
] as const

function states(plan: Plan): string[] {
  const out = new Set<string>()
  const e = expected(plan)
  if (plan.students.length > 1) out.add('several students')
  if (plan.unknown && plan.found) out.add('an id that names none')
  if (!plan.found) out.add('nothing found')
  const firstRun = plan.terms.indexOf('run')
  if (firstRun < 0) out.add('no term run yet')
  if (firstRun % 2 === 1) out.add('the first run a genap')
  if (plan.terms.some((t, k) => t === 'closed' && k < Math.max(firstRun, 0) + 1)) out.add('a term closed without running')
  for (const t of targetsOf(plan)) {
    const st = defined(plan.students[t.i])
    const o = e.first.entries.find((x) => x.who === t.who)!.outcome
    const s = standing(plan, st, t.which)
    if (o.lulus) {
      out.add('made Lulus')
      if (st.levels[t.which] === 'd3') out.add('a D3 made Lulus')
      if (countedMagang(st, t.which)?.on !== t.which) out.add('Lulus on a carried magang')
      const on = finalOn(st, t.which)
      if (plan.round === null) out.add('Lulus with no gelombang open')
      else if (on <= plan.round) out.add(on === plan.round ? 'joins on its Pendaftaran tutup' : 'joins the open gelombang')
      else {
        out.add('waits: the final day after Pendaftaran tutup')
        if (on === TUGAS_AKHIR_ON && LAPORAN_ON <= plan.round) out.add('a D3 waits though its laporan came in before Pendaftaran tutup')
      }
    } else {
      const add = (reason: string, subject: string, name: string) => o.reason === reason && o.facts.subject === subject && out.add(name)
      add('LAPORAN_BELUM_ADA', 'magang berjalan', 'still on magang')
      if (o.reason === 'BUKAN_IN_HOUSE') out.add(t.which < st.levels.length - 1 ? 'the earlier entry asked' : st.status === 'lulus' ? 'already Lulus' : 'away')
      add('LAPORAN_BELUM_ADA', 'magang belum selesai', 'magang not finished')
      if (o.facts.subject === 'magang belum selesai' && st.magang?.on !== t.which && st.magang?.end === 'kembali') out.add('a magang of the earlier entry not carried')
      add('LAPORAN_BELUM_ADA', 'laporan', 'no laporan')
      add('NILAI_BELUM_ADA', 'ujian', 'ujian incomplete')
      add('NILAI_TIDAK_LULUS', 'ujian', 'ujian 0')
      add('TUGAS_AKHIR_BELUM_ADA', 'tugas akhir', 'no tugas akhir document')
      add('NILAI_BELUM_ADA', 'tugas akhir', 'tugas akhir incomplete')
      add('NILAI_TIDAK_LULUS', 'tugas akhir', 'tugas akhir 0')
      add('KURIKULUM_BELUM_SELESAI', 'kurikulum', 'a kurikulum semester missing')
      add('NILAI_MATA_KULIAH', 'mata kuliah', 'mata kuliah to finish')
      if (o.reason === 'NILAI_MATA_KULIAH' && s.gaps.length > 5) out.add('more than five mata kuliah')
      if (o.reason === 'NILAI_MATA_KULIAH' && s.gaps.length === 5) out.add('exactly five mata kuliah')
      if (o.reason === 'BIAYA_KULIAH_BELUM_LUNAS') out.add(o.facts.tokens.length ? 'biaya owed' : 'biaya not filled')
      if (o.reason === 'BIAYA_KULIAH_BELUM_LUNAS' && st.ticked[t.which]) out.add('a tick under a Total bayar not paid')
      if (o.reason === 'BIAYA_KULIAH_BELUM_LUNAS' && !st.ticked[t.which] && st.ticked.some(Boolean)) out.add('a tick on the other entry')
    }
    const ujian = exam(st.ujian).average
    if (ujian !== null && ujian > 0 && ujian < 100 && countedMagang(st, t.which)?.laporan) out.add('ujian just above 0')
    if (o.lulus && st.fee[0] !== null && st.fee[1]! > st.fee[0]) out.add('paid over the total')
    if (o.lulus && st.fee[0] === null) out.add('lunas by the tick')
    // The kurikulum: a semester only a class that doesn't count attends; where a chain from before the system starts
    const countedSems = new Set([...s.counted.values()].map((r) => r.semester))
    const covered = new Set(s.priors.map((p) => p.semester))
    const required = [...plan.kurikulum[defined(st.levels[t.which], 'level')]].filter(([, cs]) => cs.length).map(([sem]) => sem)
    if (required.some((sem) => !countedSems.has(sem) && !covered.has(sem) && s.attended.some((r) => r.semester === sem) && (!s.before || sem >= Math.min(...s.attended.map((r) => r.semester))))) out.add('a retake in another semester')
    if (s.before && s.attended.length && Math.min(...s.attended.map((r) => r.semester)) < Math.min(...countedSems)) out.add('the count starts at a class that does not count')
    if (s.before && st.cameFrom) out.add('before the system by came from')
    if (s.before && !st.cameFrom && firstRun >= 0) out.add('before the system by intake')
    if (s.before && !s.attended.length) out.add('before the system with no class')
    if (required.some((sem) => covered.has(sem) && !s.attended.some((r) => r.semester === sem))) out.add('a nilai sebelum sistem covers a semester')
    if ([...plan.kurikulum[defined(st.levels[t.which], 'level')]].some(([, cs]) => !cs.length)) out.add('an empty kurikulum semester')
    if (st.rows.some((r) => r.entry <= t.which && r.left === 'moved' && plan.terms[r.term] !== 'none' && required.includes(r.semester) && !s.attended.some((a) => a.semester === r.semester))) out.add('a moved class attends nothing')
    if (st.rows.some((r) => r.entry <= t.which && (r.left === 'removed' || r.left === 'cancelled') && plan.terms[r.term] !== 'none' && required.includes(r.semester) && !s.attended.some((a) => a.semester === r.semester))) out.add('a removed or cancelled class attends nothing')
    if (st.rows.some((r) => r.entry <= t.which && plan.terms[r.term] === 'none')) out.add('a class in a term not started')
    if (st.rows.some((r) => r.entry > t.which)) out.add('a later entry\'s class left out')
    // The mata kuliah: a nilai sebelum sistem beside the counted attempt; a later row with no nilai, or some, after a pass
    for (const [course, r] of s.counted) {
      const has = s.priors.some((p) => p.course === course)
      if (has && valueOf(r.nilai) === null) out.add('a nilai sebelum sistem covers a missing final')
      if (has && valueOf(r.nilai) === 0) out.add('a 0 over a nilai sebelum sistem')
      const later = s.attended.filter((a) => a.course === course && a !== r && (a.term > r.term || (a.term === r.term && a.entry > r.entry)))
      if (later.some((a) => a.nilai === null)) out.add('an empty row after a pass')
      if (r.nilai === 'partial' && s.attended.some((a) => a.course === course && (valueOf(a.nilai) ?? 0) > 0)) out.add('some nilai after a pass')
    }
    const state = defined(e.lists[t.who]).state
    out.add(state === null ? 'no nilai state' : `nilai state ${state}`)
  }
  return [...out]
}

// ---- Constructed histories ----------------------------------------------------------------------------------------

const S = (g: number): number[] => [g, g, g]
// The grammar's codes: SCORES index 0 absent, 1 partial, 2 → 0, 3 → 0.01, 4 → 55, 5 → 80
const base: StudentH = { chain: 1, cameFrom: false, intake: 1, nonReguler: false, status: 0, askEarlier: false, magang: 3, ujian: S(5), ta: 2, taGraders: S(5), fee: 1, tick: 0, fill: true, rows: [], priors: [] }
const st = (o: Partial<StudentH> = {}): StudentH => ({ ...base, ...o })
const at = (course: number, term: number, semester: number, nilai: number, o: { entry?: number; left?: number } = {}) => ({ course, term, semester, nilai, entry: o.entry ?? 0, left: o.left ?? 0 })
const RUN = [1, 1, 1, 1, 1, 1]
const KUR = { d1: [[0]], d2: [[0, 1], [2]], d3: [[0, 1], [2], [3]] }
const h = (students: StudentH[], o: Partial<History> = {}): History => ({ terms: RUN, kurikulum: KUR, students, target: 0, round: 0, ...o })

const constructed: { name: string; enters: string[]; build: () => History }[] = [
  // A D2, a D3 and a D3 that continued a D2 on the D2's magang: all three Lulus; beside them an id that names none
  { name: 'three made Lulus', enters: ['several students', 'an id that names none', 'made Lulus', 'a D3 made Lulus', 'Lulus on a carried magang', 'nilai state lulus', 'Lulus with no gelombang open'],
    build: () => h([st(), st({ chain: 2 }), st({ chain: 5, magang: 4 })], { target: 1 }) },
  // The same three with a gelombang open until the laporan's day: the D2 joins on it; both D3 wait for their tugas akhir's
  { name: 'gelombang until the laporan day', enters: ['joins on its Pendaftaran tutup', 'waits: the final day after Pendaftaran tutup', 'a D3 waits though its laporan came in before Pendaftaran tutup'],
    build: () => h([st(), st({ chain: 2 }), st({ chain: 5, magang: 4 })], { round: 2 }) },
  // Until the tugas akhir's day: all three join, the D3 on the day; until the day before the laporan's: none
  { name: 'gelombang until the tugas akhir day', enters: ['joins the open gelombang', 'joins on its Pendaftaran tutup'],
    build: () => h([st(), st({ chain: 2 })], { round: 4 }) },
  { name: 'gelombang until the day before', enters: ['waits: the final day after Pendaftaran tutup'],
    build: () => h([st()], { round: 1 }) },
  // On magang, already Lulus, on Cuti
  { name: 'not in house', enters: ['still on magang', 'already Lulus', 'away', 'no nilai state'],
    build: () => h([st({ status: 1 }), st({ status: 2 }), st({ status: 3 })]) },
  // The earlier D1 entry asked, with a class of its D2 that doesn't count for it; one on Keluar
  { name: 'earlier entry asked', enters: ['the earlier entry asked', 'a later entry\'s class left out', 'away'],
    build: () => h([st({ chain: 3, askEarlier: true, rows: [at(2, 2, 2, 5, { entry: 1 })] }), st({ status: 4, magang: 0 })]) },
  // No magang; Kembali with no laporan; a D1 magang the D2 that continued it doesn't carry
  { name: 'magang', enters: ['magang not finished', 'no laporan', 'a magang of the earlier entry not carried'],
    build: () => h([st({ magang: 0 }), st({ magang: 2 }), st({ chain: 3, magang: 4 })]) },
  // The ujian with one grader short, all 0, all 0.01 (above the pass mark of 0)
  { name: 'ujian', enters: ['ujian incomplete', 'ujian 0', 'ujian just above 0', 'nilai state gagal', 'nilai state belum', 'made Lulus'],
    build: () => h([st({ ujian: [5, 5, 1] }), st({ ujian: S(2) }), st({ ujian: S(3) })]) },
  // A D3 with a dosen picked and no document, one grader short, all 0
  { name: 'tugas akhir', enters: ['no tugas akhir document', 'tugas akhir incomplete', 'tugas akhir 0'],
    build: () => h([st({ chain: 2, ta: 1 }), st({ chain: 2, taGraders: [5, 0, 5] }), st({ chain: 2, taGraders: S(2) })]) },
  // X failed in semester 1, Y passed in 2, X passed again in another program's semester 2: semester 1 was attended
  { name: 'retake in another semester', enters: ['a retake in another semester', 'made Lulus'],
    build: () => h([st({ fill: false, rows: [at(0, 0, 1, 2), at(2, 1, 2, 5), at(0, 2, 2, 5)] })], { kurikulum: { ...KUR, d2: [[0], [2]] } }) },
  // From before the system by intake (2001): X failed in semester 1 and passed in 5, so the count starts at 1 and
  // semester 2 is missing; by came from, with no class; a semester a nilai sebelum sistem covers
  { name: 'before the system', enters: ['before the system by intake', 'the count starts at a class that does not count', 'a kurikulum semester missing', 'before the system by came from', 'before the system with no class', 'a nilai sebelum sistem covers a semester'],
    build: () => h([st({ chain: 2, intake: 0, fill: false, rows: [at(0, 0, 1, 2), at(0, 3, 5, 5)] }), st({ cameFrom: true, fill: false }), st({ fill: false, rows: [at(2, 1, 2, 5)], priors: [{ course: 0, entry: 0, semester: 0, score: 8000 }] })],
      { kurikulum: { ...KUR, d2: [[0], [2]], d3: [[0], [1], [3]] } }) },
  // 2002 ganjil closed without running, 2002 genap the first run. Both attended semester 2 only: a Reguler 2002 intake
  // is from before it, so its count starts at 2; a Non-reguler one is not, so semester 1 is missing. A class in 2004 genap,
  // not started
  { name: 'first run a genap', enters: ['the first run a genap', 'a term closed without running', 'before the system by intake', 'a class in a term not started', 'a kurikulum semester missing'],
    build: () => h([st({ intake: 1, fill: false, rows: [at(2, 1, 2, 5)] }), st({ intake: 1, nonReguler: true, fill: false, rows: [at(2, 1, 2, 5), at(4, 5, 2, 5)] })],
      { terms: [2, 1, 1, 1, 1, 0], kurikulum: { ...KUR, d2: [[0], [2]] } }) },
  // No term run yet: every chain is from before the system
  { name: 'no term run', enters: ['no term run yet', 'a term closed without running'],
    build: () => h([st()], { terms: [2, 2, 0, 0, 0, 0] }) },
  // A class with no nilai and a nilai sebelum sistem; a 0 and one; an empty row and a row with some nilai after a pass
  { name: 'mata kuliah', enters: ['a nilai sebelum sistem covers a missing final', 'a 0 over a nilai sebelum sistem', 'an empty row after a pass', 'some nilai after a pass', 'mata kuliah to finish'],
    build: () => h([st({ rows: [at(0, 0, 1, 0)], priors: [{ course: 0, entry: 0, semester: 0, score: 8000 }] }), st({ rows: [at(0, 0, 1, 2)], priors: [{ course: 0, entry: 0, semester: 0, score: 5500 }] }),
      st({ rows: [at(0, 0, 1, 5), at(0, 2, 1, 0), at(1, 0, 1, 5), at(1, 2, 1, 1)] })]) },
  // Six mata kuliah at 0: five named, "dan 1 lainnya"; five: all named, no more
  { name: 'more than five', enters: ['more than five mata kuliah', 'exactly five mata kuliah'],
    build: () => h([st({ rows: [...[0, 1, 3, 4, 5].map((c) => at(c, 0, 1, 2)), at(2, 1, 2, 2)] }), st({ rows: [0, 1, 3, 4, 5].map((c) => at(c, 0, 1, 2)) })]) },
  // Owing 1.500.000; not filled in kasir; paid over the total
  { name: 'biaya', enters: ['biaya owed', 'biaya not filled', 'paid over the total'],
    build: () => h([st({ fee: 2 }), st({ fee: 0 }), st({ fee: 3 })]) },
  // SAK-111: not filled in kasir and ticked, Lulus; owing with a tick, the tick doesn't count; a D2 continued from a ticked
  // D1, its own entry not ticked
  { name: 'biaya by tick', enters: ['lunas by the tick', 'a tick under a Total bayar not paid', 'a tick on the other entry', 'biaya owed', 'biaya not filled'],
    build: () => h([st({ fee: 0, tick: 1 }), st({ fee: 2, tick: 1 }), st({ chain: 3, fee: 0, tick: 1 })]) },
  // A D3 whose only semester-1 class was moved away, its semester 2 empty in the kurikulum
  { name: 'moved class', enters: ['a moved class attends nothing', 'an empty kurikulum semester', 'a kurikulum semester missing'],
    build: () => h([st({ chain: 2, fill: false, rows: [at(0, 0, 1, 5, { left: 2 }), at(3, 3, 5, 5)] })], { kurikulum: { ...KUR, d3: [[0], [], [3]] } }) },
  // SAK-106: a D3 whose only semester-1 class it was taken out of with Keluarkan, and one whose only semester-1 class was cancelled
  { name: 'removed or cancelled class', enters: ['a removed or cancelled class attends nothing', 'a kurikulum semester missing'],
    build: () => h([st({ chain: 2, fill: false, rows: [at(0, 0, 1, 5, { left: 3 }), at(3, 3, 5, 5)] }), st({ chain: 2, fill: false, rows: [at(0, 0, 1, 5, { left: 4 }), at(3, 3, 5, 5)] })], { kurikulum: { ...KUR, d3: [[0], [], [3]] } }) },
  // The unknown id alone
  { name: 'nothing found', enters: ['nothing found'], build: () => h([st()], { target: 2 }) },
]

// ---- Driver ---------------------------------------------------------------------------------------------------------

const ROLLBACK = Symbol('rollback')
// The jurusan code in a skip message (the history's key): a token the facts compare, with the mata kuliah codes it begins
const JUR = 'JUR'
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')
const text = (s: number) => (s / 100).toFixed(2)
const PEMBIMBING = ['Format', 'Bimbingan', 'Ketepatan'] as const
const PENGUJI = ['Pendahuluan', 'Teori', 'Pembahasan', 'Presentasi', 'Materi'] as const
const COMPONENTS = ['Kehadiran', 'Tugas', 'Sikap', 'Praktik', 'Ujian'] as const

async function write(tx: DbOrTx, plan: Plan, key: string) {
  // The rounds lock before any gelombang row, the order every wisuda write takes: the gelombang oracle's copies clear
  // those rows under it, so taking it later could deadlock with them
  await lockRounds(tx)
  // The first term run decides who is from before the system: an earlier one left by the suite stops counting as run here
  await tx.update(terms).set({ startedAt: null }).where(sql`${terms.startedAt} is not null and ${terms.academicYear} < ${FIRST_YEAR + 3}`)
  const termIds: string[] = []
  for (const [r, state] of plan.terms.entries()) {
    const academicYear = FIRST_YEAR + Math.floor(r / 2)
    const kind = r % 2 ? 'genap' : 'ganjil'
    termIds.push(defined((await tx.insert(terms).values({ academicYear, kind, ...usualTermDates(academicYear, kind), startedAt: state === 'run' ? new Date() : null, closedAt: state === 'none' ? null : new Date() }).returning({ id: terms.id }))[0]).id)
  }
  // A closed gelombang whose Pendaftaran tutup is after every final day, and the open one or none: the suite's open one closes
  const round = async (name: string, registrationClosesOn: string, closedAt: Date | null) =>
    defined((await tx.insert(graduationRounds).values({ name, registrationClosesOn, paymentInstructions: 'Oracle', closedAt }).returning({ id: graduationRounds.id }))[0]).id
  await tx.update(graduationRounds).set({ closedAt: new Date() }).where(isNull(graduationRounds.closedAt))
  const rounds = { closed: await round(`Gelombang ${key} lalu`, '2026-12-31', new Date()), open: plan.round === null ? null : await round(`Gelombang ${key}`, plan.round, null) }
  const { id: jurusanId } = firstRow(await tx.insert(jurusan).values({ code: key, name: `Oracle ${key}` }).returning({ id: jurusan.id }))
  const courseIds: string[] = []
  const courseAt = (i: number) => defined(courseIds[i], `course ${i}`)
  for (let c = 0; c < COURSES; c++) {
    courseIds.push(defined((await tx.insert(courses).values({ code: `${key}${code(c)}`, name: `Mata Kuliah ${LETTER[c]}`, sks: 2, weightKehadiran: 20, weightTugas: 10, weightSikap: 10, weightPraktik: 35, weightUjian: 25 }).returning({ id: courses.id }))[0]).id)
  }
  for (const level of LEVELS) for (const [semester, cs] of plan.kurikulum[level]) {
    const { id: packageId } = firstRow(await tx.insert(curriculumPackages).values({ jurusanId, level, semester, createdAt: KURIKULUM_MADE }).returning({ id: curriculumPackages.id }))
    if (cs.length) await tx.insert(curriculumPackageCourses).values(cs.map((c) => ({ packageId, courseId: courseAt(c) })))
  }
  const user = async (name: string) => defined((await tx.insert(users).values({ name, email: `${randomUUID()}@oracle.test`, passwordHash: 'x', phone: '081234567890' }).returning({ id: users.id }))[0]).id
  const actor = await user(`${key} Staf`)
  const dosen = await user(`${key} Dosen`)
  const { id: partnerId } = firstRow(await tx.insert(partners).values({ name: `Hotel ${key}`, type: 'hotel', startDate: '2025-01-01', endDate: '2027-12-31' }).returning({ id: partners.id }))
  const grade = async (gs: Score[], target: { exam: 'ujian_laporan'; magangId: string } | { exam: 'tugas_akhir'; tugasAkhirId: string }) => {
    const rows = gs.flatMap((g, k) => {
      if (g === null) return []
      const aspects = k === 0 ? PEMBIMBING : PENGUJI
      const value = (j: number) => (g === 'partial' ? (j === 0 ? '70.00' : null) : text(g))
      return [{ ...target, role: defined((['pembimbing', 'penguji_1', 'penguji_2'] as const)[k], 'grader role'), dosenId: target.exam === 'ujian_laporan' && k === 0 ? null : dosen, ...Object.fromEntries(aspects.map((a, j) => [`score${a}`, value(j)])) }]
    })
    if (rows.length) await tx.insert(examGrades).values(rows)
  }
  const ids: string[][] = []
  let kelas = 0
  for (const [i, s] of plan.students.entries()) {
    const { id: studentId } = firstRow(await tx.insert(students).values({ userId: await user(`${key} Mahasiswa ${i}`), nim: `L${key}${i}`, gender: 'l', totalFee: s.fee[0], paidAmount: s.fee[1] }).returning({ id: students.id }))
    const entries: string[] = []
    const entryAt = (i: number) => defined(entries[i], `entry ${i}`)
    for (const [k, level] of s.levels.entries()) {
      const intakeYear = s.intakeYear + k
      const { id } = firstRow(await tx.insert(studentProfiles).values({ studentId, jurusanId, level, intakeYear, intakeWave: s.nonReguler ? 'non_reguler' : 'reguler', angkatan: intakeYear % 100, previousProfileId: entries[k - 1] ?? null, cameFromLevel: k === 0 ? s.cameFrom : null }).returning({ id: studentProfiles.id }))
      entries.push(id)
    }
    const last = s.levels.length - 1
    for (const [k, on] of s.ticked.entries()) {
      if (on) await tx.update(studentProfiles).set({ lunasConfirmedAt: new Date('2026-08-01T02:00:00Z'), lunasConfirmedBy: actor }).where(eq(studentProfiles.id, entryAt(k)))
    }
    let magangId: string | null = null
    if (s.magang) {
      magangId = await insertMagang(tx, { profileId: entryAt(s.magang.on), supervisorId: dosen, partnerId, startedOn: '2025-09-01', ...(s.magang.end && { endedOn: '2026-03-01', endedAs: s.magang.end }) })
      if (s.magang.laporan) {
        await tx.update(magang).set({ laporanDriveId: `d-${key}-${i}`, laporanName: 'laporan.pdf', laporanReceivedOn: LAPORAN_ON, laporanReceivedAt: new Date('2026-03-02T10:00:00+08:00') }).where(eq(magang.id, magangId))
        await grade(s.ujian, { exam: 'ujian_laporan', magangId })
      }
    }
    for (const [k, id] of entries.entries()) {
      const status = k < last ? 'naik_program' : s.status
      await firstPeriod(tx, id, studentId, { status, startedOn: SINCE, reason: status === 'cuti' || status === 'keluar' ? 'Oracle' : null, magangId: status === 'training' ? magangId : null })
    }
    if (s.ta !== null) {
      const document = Array.isArray(s.ta) ? { driveId: `t-${key}-${i}`, name: 'tugas-akhir.pdf', receivedOn: TUGAS_AKHIR_ON, receivedAt: new Date('2026-07-01T10:00:00+08:00') } : {}
      const { id: tugasAkhirId } = firstRow(await tx.insert(tugasAkhir).values({ studentProfileId: entryAt(last), ...document }).returning({ id: tugasAkhir.id }))
      if (Array.isArray(s.ta)) await grade(s.ta, { exam: 'tugas_akhir', tugasAkhirId })
      else await tx.insert(examGrades).values({ exam: 'tugas_akhir', tugasAkhirId, role: 'pembimbing', dosenId: dosen })
    }
    for (const r of s.rows) {
      const { id: cohortId } = firstRow(await tx.insert(cohorts).values({ jurusanId, intakeYear: 2002, label: `K${kelas++}`, currentSemester: r.semester }).returning({ id: cohorts.id }))
      // A row left for a cancellation sits in a cancelled class, as Batalkan kelas kuliah leaves it
      const { id: offeringId } = firstRow(await tx.insert(classOfferings).values({ termId: defined(termIds[r.term], 'term'), cohortId, courseId: courseAt(r.course), semester: r.semester, ...(r.left === 'cancelled' && { cancelledAt: new Date() }) }).returning({ id: classOfferings.id }))
      const value = (j: number) => (r.nilai === null ? null : r.nilai === 'partial' ? (j === 0 ? '70.00' : null) : text(r.nilai))
      await tx.insert(enrollments).values({ studentProfileId: entryAt(r.entry), offeringId, ...Object.fromEntries(COMPONENTS.map((c, j) => [`score${c}`, value(j)])), ...(r.left && { leftAt: new Date(), leftReason: r.left }) })
    }
    for (const p of s.priors) await tx.insert(priorCourseGrades).values({ studentProfileId: entryAt(p.entry), courseId: courseAt(p.course), semester: p.semester, sks: 2, score: text(p.score) })
    ids.push(entries)
  }
  return { actor, ids, rounds }
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  // Keys of this history alone: oracle-gaps runs copies side by side against one database
  const key = letters(5)
  const norm = <T>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll(key, '')) as T
  try {
    await db.transaction(async (tx) => {
      const { actor, ids, rounds } = await write(tx, plan, key)
      const targets = targetsOf(plan).map((t) => ({ who: t.who, id: defined(defined(ids[t.i])[t.which], 'entry id') }))
      const unknown = randomUUID()
      const whoOf = (id: string) => targets.find((t) => t.id === id)?.who ?? (id === unknown ? 'the unknown id' : `stray ${id}`)
      // The three lists, as the student page and the Magang page read them before the press
      const lists: Record<string, unknown> = {}
      for (const t of targets) {
        // Each list on its own savepoint: one that throws is observed as its error, and the rest still read
        const read = async <T>(f: (s: DbOrTx) => Promise<T>) => {
          try {
            return await tx.transaction(f)
          } catch (error) {
            return { error: String(error) }
          }
        }
        lists[t.who] = norm({
          kurikulum: await read((s) => missingKurikulumSemesters(s, t.id)),
          gaps: await read((s) => courseGaps(s, t.id)),
          state: await read(async (s) => (await s.select({ s: nilaiStateSql }).from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
            .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, t.id)))[0]?.s ?? null),
        })
      }
      observe('lists', lists)
      const ask = [...targets.map((t) => t.id), ...(plan.unknown ? [unknown] : [])]
      const press = async (checkpoint: string) => {
        try {
          // A savepoint, so a refusal leaves the transaction usable for what follows
          const r = await tx.transaction((t) => luluskanIn(t, { ids: ask }, { id: actor, ip: null }, TODAY))
          observe(checkpoint, norm({
            changed: r.changed,
            entries: [...r.changedIds.map((id) => ({ who: whoOf(id), outcome: { lulus: true } })),
              ...r.skipped.map((k) => ({ who: whoOf(k.id), outcome: { lulus: false, nim: k.nim, name: k.name, reason: k.reason, facts: factsOf(k.message.replaceAll(key, JUR)) } }))]
              .sort((a, b) => (a.who < b.who ? -1 : a.who > b.who ? 1 : 0)),
          }))
        } catch (error) {
          observe(checkpoint, { error: String(error) })
        }
      }
      await press('first')
      await press('second')
      const written: Record<string, unknown> = {}
      const transkrip: Record<string, unknown> = {}
      const gelombang: Record<string, unknown> = {}
      const roundOf = (id: unknown) => (id == null ? null : id === rounds.open ? 'open' : id === rounds.closed ? 'closed' : 'another')
      for (const t of targets) {
        const [period] = await tx.select({ status: currentPeriods.status, since: currentPeriods.since }).from(currentPeriods).where(eq(currentPeriods.studentProfileId, t.id))
        const [record] = await tx.select({ via: wisudaRecords.lulusVia }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, t.id))
        const audits = await tx.select({ actorId: auditLogs.actorId, before: auditLogs.before, after: auditLogs.after }).from(auditLogs)
          .where(and(eq(auditLogs.action, 'student.lulus'), eq(auditLogs.entityType, 'student'), eq(auditLogs.entityId, t.id)))
        const [entry] = await tx.select({ roundId: wisudaEntries.roundId }).from(wisudaEntries).where(eq(wisudaEntries.studentProfileId, t.id))
        gelombang[t.who] = { entry: roundOf(entry?.roundId), audit: audits.map((a) => roundOf((a.after as { roundId?: unknown } | null)?.roundId)) }
        written[t.who] = {
          status: period?.status ?? null, since: period?.since ?? null, via: record?.via ?? null,
          audits: audits.map((a) => {
            const after = a.after as { status?: unknown; statusSince?: unknown; via?: unknown } | null
            return { byActor: a.actorId === actor, before: a.before, after: { status: after?.status, statusSince: after?.statusSince, via: after?.via } }
          }),
        }
        try {
          const tr = await tx.transaction((s) => transkripOf(s, t.id))
          // Kurikulum mata kuliah never taken here wait for their nilai sebelum sistem, not for Luluskan (SAK-70)
          transkrip[t.who] = { missing: tr.missing - tr.notTaken.length, failed: tr.failed }
        } catch (error) {
          transkrip[t.who] = { error: String(error) }
        }
      }
      observe('written', written)
      observe('transkrip', transkrip)
      observe('gelombang', gelombang)
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

/**
 * The facts a skip message names, its wording left free: what it is about by the name it gives it, the status labels
 * it names, and its numbers and codes in order (dosen done, an average, semesters, a program, mata kuliah and their
 * final, how many more, the sisa)
 */
const SUBJECTS: [RegExp, string][] = [
  [/Masih magang/, 'magang berjalan'], [/menyelesaikan magang/, 'magang belum selesai'], [/^Laporan akhir/, 'laporan'],
  [/ujian laporan magang/, 'ujian'], [/[Tt]ugas akhir/, 'tugas akhir'], [/perkuliahan semester/, 'kurikulum'],
  [/[Nn]ilai mata kuliah/, 'mata kuliah'], [/[Bb]iaya kuliah/, 'biaya'], [/^(Sudah|Statusnya)/, 'status'],
]
function factsOf(message: string): Facts {
  return {
    subject: SUBJECTS.find(([re]) => re.test(message))?.[1] ?? message,
    labels: message.match(/\b(Lulus|Naik program|Cuti|Keluar)\b/g) ?? [],
    tokens: message.match(/(?<![A-Za-z0-9])\d+(?:[.,]\d+)*|\b[A-Z][A-Z0-9]+\b/g) ?? [],
  }
}

// ---- Laws ---------------------------------------------------------------------------------------------------------

const value = (trace: ReadonlyArray<Observation>, checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value
const slice = (lists: unknown, field: 'kurikulum' | 'gaps' | 'state') =>
  lists && typeof lists === 'object' ? Object.fromEntries(Object.entries(lists as Record<string, Record<string, unknown>>).map(([k, v]) => [k, v?.[field]])) : lists
const replace = (trace: ReadonlyArray<Observation>, checkpoint: string, f: (v: never) => unknown) => trace.map((o) => (o.checkpoint === checkpoint ? { ...o, value: f(o.value as never) } : o))

const histories = { arbitrary: history, states: [...STATES], runs: 30, fixedSeeds: [1], bases: 1, constructed }
const DECIDED = 'Decision by dharmawipraja (GitHub dharmawipraja), 2026-12-12'
const LIMITS = 'Up to three students of one jurusan, one magang and one tugas akhir each; terms 2002 to 2004, intakes 2001 to 2004; one final day per program (the laporan\'s, a D3\'s tugas akhir\'s) and one open gelombang at most; kasir\'s figures and the locks against other writers are outside; the newest-row tiebreak within one term and entry never decides.'
const DECIDE = 'the decision'
const KURIKULUM = 'the kurikulum'
const MATA_KULIAH = 'the mata kuliah'
const STATE = 'the nilai state'
const WRITTEN = 'what a Lulus writes'
const TRANSKRIP = 'a complete transkrip'
const GELOMBANG = 'the gelombang'

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.decision',
  owns: ['src/modules/magang/laporan.ts#luluskanIn', 'src/modules/offerings/nilai-math.ts#missingKurikulumSemesters', 'src/modules/offerings/nilai-math.ts#courseGaps',
    'src/modules/offerings/nilai-math.ts#kurikulumMissingSql', 'src/modules/offerings/nilai-math.ts#courseFinalMissingSql', 'src/modules/offerings/nilai-math.ts#courseFinalFailedSql', 'src/modules/magang/state.ts#nilaiStateSql'],
  law: {
    statement: 'For every list of entries, each found is changed or skipped exactly once and an id that names none is left out; it is made Lulus exactly when every check passes, else skipped with the first that fails (status, a counted magang back from Kembali, the laporan, the nilai ujian laporan magang, for a D3 the tugas akhir and its nilai, the kurikulum, the mata kuliah, biaya kuliah lunas: kasir\'s Total bayar paid, or with none at kasir the entry ticked Lunas, dikonfirmasi keuangan), naming the student and what is missing; a second press skips every new Lulus as Sudah Lulus.',
    authority: `${DECIDED}, merging the second press and each entry once into this law, and the facts a skip names; ARCHITECTURE.md (Luluskan checks in this order); laporan.ts luluskan ("anyone else is skipped and named with what is missing"), luluskanSkip ("Sudah Lulus"); the tick for lunas while kasir has no Total bayar: owner 2026-12-13, SAK-64 option A, SAK-111.`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('first press', DECIDE, value(trace, 'first'), e.first, 'another entry changed or skipped, or a skip naming other facts')
    ?? differs('second press', DECIDE, value(trace, 'second'), e.second, 'a second press that changes or skips differently') ?? pass,
  calibrations: [{
    name: 'semester 1 named for a retake in semester 2', law: DECIDE, history: { constructed: 'retake in another semester' },
    corrupt: (trace) => replace(trace, 'first', () => ({ changed: 0, entries: [{ who: 'S0', outcome: { lulus: false, nim: 'L0', name: ' Mahasiswa 0', reason: 'KURIKULUM_BELUM_SELESAI', facts: { subject: 'kurikulum', labels: [], tokens: ['1', 'D2', JUR] } } }] })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.kurikulum',
  owns: ['src/modules/offerings/nilai-math.ts#missingKurikulumSemesters', 'src/modules/offerings/nilai-math.ts#kurikulumMissingSql'],
  law: {
    statement: 'For every entry, the kurikulum semesters named are those of its kurikulum that hold a mata kuliah, from 1, that no attended class (a class row of the chain in a started semester, not left for a move, a removal or a cancelled class) and no nilai sebelum sistem of the chain covers; a chain from before the system counts from its first attended semester, and not at all with none.',
    authority: `${DECIDED}: any attended class counts, and the count of a chain from before the system starts at its first attended class (ARCHITECTURE.md: "from the first semester it has class rows"); owner ruling R2, revised 2026-12-02; owner 2026-12-08 (nilai sebelum sistem cover their semesters); owner 2026-12-13, SAK-106 (a class row left by Keluarkan or a cancelled class attends nothing); spec 2026-12-01 "Luluskan".`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('kurikulum', KURIKULUM, slice(value(trace, 'lists'), 'kurikulum'), slice(e.lists, 'kurikulum'), 'other semesters named') ?? pass,
  calibrations: [{
    name: 'the counted attempt alone attends', law: KURIKULUM, history: { constructed: 'retake in another semester' },
    corrupt: (trace) => replace(trace, 'lists', (l: Record<string, object>) => ({ ...l, S0: { ...l.S0, kurikulum: [1] } })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.mataKuliah',
  owns: ['src/modules/offerings/nilai-math.ts#courseGaps', 'src/modules/offerings/nilai-math.ts#courseFinalMissingSql', 'src/modules/offerings/nilai-math.ts#courseFinalFailedSql'],
  law: {
    statement: 'For every entry, the mata kuliah named are each one of the chain whose counted attempt (the latest attended row, a row with no nilai at all not replacing when another passed) has no final and no nilai sebelum sistem of the chain, or a final of 0, with that final, by code.',
    authority: `${DECIDED}: a passed nilai sebelum sistem passes the mata kuliah when its counted attempt has no final, as on the transkrip; a 0 still fails (decision 2026-12-11, "the 0 wins"); ARCHITECTURE.md ("A mata kuliah passes when its latest final nilai is above 0").`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('mata kuliah', MATA_KULIAH, slice(value(trace, 'lists'), 'gaps'), slice(e.lists, 'gaps'), 'other mata kuliah named') ?? pass,
  calibrations: [{
    name: 'a mata kuliah a nilai sebelum sistem covers named', law: MATA_KULIAH, history: { constructed: 'mata kuliah' },
    corrupt: (trace) => replace(trace, 'lists', (l: Record<string, object>) => ({ ...l, S0: { ...l.S0, gaps: [{ code: 'MKA', name: 'Mata Kuliah A', final: null }] } })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.nilaiState',
  owns: ['src/modules/magang/state.ts#nilaiStateSql', 'src/modules/offerings/nilai-math.ts#kurikulumMissingSql', 'src/modules/offerings/nilai-math.ts#courseFinalMissingSql', 'src/modules/offerings/nilai-math.ts#courseFinalFailedSql'],
  law: {
    statement: 'For every In house entry back from Kembali, the Nilai state is gagal when the nilai ujian laporan magang, a D3\'s nilai tugas akhir or a counted final is 0, else belum while one of them is missing or a kurikulum semester is, else lulus; none for anyone else.',
    authority: `${DECIDED} (law 4 as proposed); ARCHITECTURE.md ("so they never say ready when Luluskan would skip"); state.ts NILAI_STATES.`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('nilai state', STATE, slice(value(trace, 'lists'), 'state'), slice(e.lists, 'state'), 'another Nilai state') ?? pass,
  calibrations: [{
    name: 'lulus while the ujian is short of a dosen', law: STATE, history: { constructed: 'ujian' },
    corrupt: (trace) => replace(trace, 'lists', (l: Record<string, object>) => ({ ...l, S0: { ...l.S0, state: 'lulus' } })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.written',
  owns: ['src/modules/magang/laporan.ts#luluskanIn'],
  law: {
    statement: 'For every entry Luluskan makes Lulus, it is Lulus from the given day, its wisuda record says luluskan, and one student.lulus audit row by the actor names it; a skipped entry keeps its status and gets neither.',
    authority: `${DECIDED} (law 5 as proposed); laporan.ts luluskan ("becomes Lulus today … every Lulus has an actor"); graduation/join.ts becomeLulus.`,
    limits: `${LIMITS} The audit row's gelombang is the gelombang law's.`,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('written', WRITTEN, value(trace, 'written'), e.written, 'another status, day, wisuda record or audit row') ?? pass,
  calibrations: [{
    name: 'Lulus from the day before', law: WRITTEN, history: { constructed: 'three made Lulus' },
    corrupt: (trace) => replace(trace, 'written', (w: Record<string, object>) => ({ ...w, S0: { ...w.S0, since: '2026-08-31' } })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.transkrip',
  owns: ['src/modules/magang/laporan.ts#luluskanIn'],
  law: {
    statement: 'For every entry Luluskan makes Lulus, its transkrip has no nilai missing and none failed, but for kurikulum mata kuliah never taken here (`notTaken`), so its download is refused for nothing else.',
    authority: `${DECIDED} (law 8 as proposed), amended by dharmawipraja 2026-12-13 for the kurikulum mata kuliah never taken here, which wait for their nilai sebelum sistem (SAK-70); ARCHITECTURE.md (the transkrip download refuses TRANSKRIP_BELUM_LENGKAP).`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => {
    const t = value(trace, 'transkrip') as Record<string, unknown> | undefined
    return differs('transkrip', TRANSKRIP, Object.fromEntries(e.lulus.map((w) => [w, t?.[w]])), Object.fromEntries(e.lulus.map((w) => [w, { missing: 0, failed: 0 }])), 'a Lulus whose transkrip has a nilai missing or failed') ?? pass
  },
  calibrations: [{
    name: 'a Lulus with a nilai missing on its transkrip', law: TRANSKRIP, history: { constructed: 'three made Lulus' },
    corrupt: (trace) => replace(trace, 'transkrip', (t: Record<string, object>) => ({ ...t, S1: { missing: 1, failed: 0 } })),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'luluskan.gelombang',
  owns: ['src/modules/magang/laporan.ts#luluskanIn', 'src/modules/graduation/join.ts#becomeLulus'],
  law: {
    statement: 'For every entry Luluskan makes Lulus, it joins the open gelombang exactly when its final document\'s day (the laporan\'s, or a D3\'s tugas akhir\'s) is on or before that gelombang\'s Pendaftaran tutup; otherwise it joins none. Its wisuda entry and its student.lulus audit row name the same gelombang.',
    authority: `${DECIDED} (the gelombang law as proposed); graduation/join.ts joinableRound (the owner, 2026-11-18; SPI 2026-12-01); test/laporan.test.ts ("the laporan day decides the gelombang", "a laporan received at 23:30 WITA on the Pendaftaran tutup day joins that gelombang").`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  // Only the entries made Lulus: the law says nothing of the rest
  check: (_p, trace, e): Verdict => {
    const g = value(trace, 'gelombang') as Record<string, unknown> | undefined
    return differs('gelombang', GELOMBANG, Object.fromEntries(e.lulus.map((w) => [w, g?.[w]])), e.gelombang, 'a Lulus in another gelombang, or in one it should wait past') ?? pass
  },
  calibrations: [{
    name: 'a D3 joins by its laporan day', law: GELOMBANG, history: { constructed: 'gelombang until the laporan day' },
    corrupt: (trace) => replace(trace, 'gelombang', (g: Record<string, object>) => ({ ...g, S1: { entry: 'open', audit: ['open'] } })),
  }],
})
