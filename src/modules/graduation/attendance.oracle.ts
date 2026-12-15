/*
This oracle owns Catat kehadiran dan tutup (`closeRoundIn`) and Koreksi kehadiran (`fixAttendanceIn`) in
src/modules/graduation/attendance.ts: how each student of a gelombang ends, who becomes Alumni, and what a correction may
change and where it sends the student.

```ts
await closeRoundIn(tx, g1, { hadir: [ticked record ids] }, actor, afterTheCeremony) // → { diwisuda, tidakHadir, menunggu, alumni, alumniBatal }
await fixAttendanceIn(tx, g1, { id: record, hadir: false, reason }, actor) // → Tidak hadir: waits, and joins the open gelombang its final day allows
```

Why does a student who ended "biaya kuliah belum lunas" become Hadir by Koreksi, but one who wrote "Sakit" never does?
Closing wrote the first reason itself, for a payment: once the fee is ticked and biaya kuliah is lunas, the correction is
that they came. The second is the student's own word that they didn't come.

Three parts decide it. The word a student has in the gelombang when it closes (Terdaftar, Belum bayar, Belum lunas, Tidak
ikut with their own reason), from the fee tick, biaya kuliah, and the reason. Who is Batal wisuda, and who already has a
Status alumni. The open gelombang a student who waits again may join, by its Pendaftaran tutup and their final day.

The laws (spec 2026-11-18 §6.4; attendance.ts closeRound, fixAttendance; the owner, 2026-11-18 and 2026-12-09; adopted
by decision, 2026-12-12):
1. For every gelombang closed after its ceremony, each student in it ends as: Terdaftar and ticked, Hadir; Terdaftar not
   ticked, Tidak hadir; Belum bayar, Tidak ikut "belum bayar biaya wisuda", written by closing; Belum lunas, Tidak ikut
   "biaya kuliah belum lunas", written by closing; Tidak ikut, with their own reason. The gelombang is closed.
2. Closing before the ceremony or with no ceremony date (CEREMONY_NOT_PASSED), ticking anyone not Terdaftar
   (HADIR_NOT_ALLOWED), or closing a closed gelombang (ROUND_CLOSED) is refused, and nothing changes.
3. Closing makes every student of the gelombang, and every Batal wisuda student, with no Status alumni Alumni from the
   closing day (WITA); one with a Status alumni keeps it. The counts it reports are what happened.
4. Koreksi flips Hadir and Tidak hadir, and turns a Tidak ikut closing wrote into Hadir only, with the fee ticked
   (BELUM_BAYAR) and biaya kuliah lunas (BIAYA_KULIAH_BELUM_LUNAS). A Tidak ikut with the student's own reason, the same
   outcome again (FIX_NOT_ALLOWED), Hadir while Batal wisuda (BATAL_WISUDA), and any correction once a later gelombang has
   closed (LATER_ROUND_CLOSED) are refused, and a refusal changes nothing.
5. Made Hadir by Koreksi, the student leaves the open gelombang; made Tidak hadir, they wait and join the open gelombang
   when its Pendaftaran tutup reaches their final day. Status alumni doesn't change.

How the oracle knows. Each history is up to six students in gelombang G1 (Terdaftar, Belum bayar, Belum lunas, Tidak
ikut with their own reason, which may be closing's own words typed by staff), Batal wisuda outside it, or Lulus and
waiting outside it, some with a Status alumni already, each with a laporan day. Then: maybe a refused close (before the
ceremony, with no ceremony date, or ticking one who isn't Terdaftar), the close of G1 at its ceremony's very moment or
the day after with some Terdaftar ticked, maybe a second close, maybe G2 opening, up to twelve of Koreksi on G1, the fee
ticked, biaya kuliah paid (at kasir, or with no Total bayar there by the tick Lunas, dikonfirmasi keuangan, SAK-111), or
Batal wisuda; and maybe G2 closing, then one more Koreksi on G1. The driver writes the
students in a transaction after clearing the wisuda tables there, runs each step on a savepoint, reads after each one
every entry (gelombang, outcome, reason, written by closing), which gelombangs are closed, and each student's Status
alumni and its day; and rolls back. The fee tick, the payment and Batal wisuda are written as their actions write them
(Batal wisuda takes the student out of the open gelombang). The model reads the plan alone.

Limits. Kasir is not asked: the stored figures decide (syncKasir and its fallback are the suite's). The attendance
sheet, its pre-ticks and notes; the audit rows; concurrent writers. One jurusan, D2, every student with a laporan.
*/
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang } from '../magang/schema.ts'
import { insertMagang } from '../magang/service.ts'
import { partners } from '../partners/schema.ts'
import { firstPeriod } from '../students/periods.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { closeRoundIn, fixAttendanceIn } from './attendance.ts'
import { createRoundIn, lockRounds } from './rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { defined } from '../../lib/test-support.ts'

// ---- Histories --------------------------------------------------------------------------------------------------

// A student's place when G1 closes: in G1 as Terdaftar, Belum bayar, Belum lunas, Tidak ikut with their own reason; Batal,
// outside; or Lulus and waiting outside, their laporan after G1's Pendaftaran tutup
const KINDS = ['terdaftar', 'belum_bayar', 'belum_lunas', 'tidak_ikut', 'batal', 'outside'] as const
type Kind = (typeof KINDS)[number]
const LAPORAN = ['2026-03-01', '2026-05-01', '2026-08-01'] as const
const G2_DAYS = [LAPORAN[1], LAPORAN[2]] as const
const G1_DAY = '2026-03-31'
const G1_CEREMONY = new Date('2026-04-10T09:00:00+08:00')
const G2_CEREMONY = '2026-09-10T09:00:00+08:00'
// When a close is pressed: before the ceremony, at its very moment, or the day after
const AT = {
  G1: { before: new Date('2026-04-09T09:00:00+08:00'), at: G1_CEREMONY, after: new Date('2026-04-11T09:00:00+08:00') },
  G2: { before: new Date('2026-09-09T09:00:00+08:00'), at: new Date(G2_CEREMONY), after: new Date('2026-09-11T09:00:00+08:00') },
}
const CLOSING_DAY = { G1: { at: '2026-04-10', after: '2026-04-11' }, G2: { at: '2026-09-10', after: '2026-09-11' } }
// A reason the student gave; the second is closing's own words, typed by staff
const OWN_REASONS = ['Sakit', 'biaya kuliah belum lunas'] as const
const BELUM_BAYAR = 'belum bayar biaya wisuda'
const BELUM_LUNAS = 'biaya kuliah belum lunas'
const LANDBASE = 'landbase 2026-01-15'

// noTotal: kasir has no Total bayar, so biaya kuliah is lunas by Staf Akademik's tick Lunas, dikonfirmasi keuangan (SAK-111)
const student = fc.record({ kind: fc.integer({ min: 0, max: KINDS.length - 1 }), ticked: fc.boolean(), noTotal: fc.boolean(), alumni: fc.boolean(), laporan: fc.integer({ min: 0, max: LAPORAN.length - 1 }), own: fc.integer({ min: 0, max: OWN_REASONS.length - 1 }) })
// k: 0 Koreksi of student i to Hadir or Tidak hadir, 1 biaya kuliah paid, 2 the fee ticked, 3 Batal wisuda
const event = fc.record({ k: fc.integer({ min: 0, max: 3 }), i: fc.integer({ min: 0, max: 5 }), hadir: fc.boolean() })
const history = fc.record({
  students: fc.array(student, { minLength: 1, maxLength: 6 }),
  // 0 none; a refused close first: 1 before the ceremony, 2 with no ceremony date, 3 ticking one who isn't Terdaftar
  early: fc.integer({ min: 0, max: 3 }),
  // G1 closed at the very moment of its ceremony rather than the day after
  exact: fc.boolean(),
  again: fc.boolean(),
  // 0 no G2; else G2 opens until G2_DAYS[g2 - 1]
  g2: fc.integer({ min: 0, max: G2_DAYS.length }),
  events: fc.array(event, { maxLength: 12 }),
  closeG2: fc.boolean(),
})
type StudentH = { kind: number; ticked: boolean; noTotal: boolean; alumni: boolean; laporan: number; own: number }
type EventH = { k: number; i: number; hadir: boolean }
type History = { students: StudentH[]; early: number; exact: boolean; again: boolean; g2: number; events: EventH[]; closeG2: boolean }

// ---- Plan and model -----------------------------------------------------------------------------------------------

type Round = 'G1' | 'G2'
type Student = { kind: Kind; ticked: boolean; noTotal: boolean; alumni: boolean; laporanOn: string; own: string }
type Step =
  | { do: 'close'; round: Round; when: 'before' | 'noDate' | 'at' | 'after'; ticks: number[] }
  | { do: 'open'; day: string }
  | { do: 'fix'; i: number; hadir: boolean }
  | { do: 'pay' | 'tick' | 'batal'; i: number }
type Plan = { students: Student[]; steps: Step[] }
// After a step: every entry (gelombang, student, outcome, reason, written by closing), the closed gelombangs, each Status alumni
type Snap = { entries: string[]; closed: string[]; alumni: string[] }
type Seen = { answer: string; snap: Snap }

type Entry = { outcome: 'hadir' | 'tidak_hadir' | 'tidak_ikut' | null; reason: string | null; auto: boolean }
const label = (i: number) => `S${i}`

/** The plan run on the rules: each step's answer and what holds after it */
function run(plan: Plan): Seen[] {
  const n = plan.students.length
  const fee = plan.students.map((s) => s.kind === 'terdaftar' || s.kind === 'belum_lunas' || s.kind === 'tidak_ikut')
  const lunas = plan.students.map((s) => s.kind !== 'belum_lunas')
  const batal = plan.students.map((s) => s.kind === 'batal')
  const alumni: (string | null)[] = plan.students.map((s) => (s.alumni ? LANDBASE : null))
  const entries: Partial<Record<Round, Map<number, Entry>>> = { G1: new Map() }
  for (const [i, s] of plan.students.entries()) if (s.kind !== 'batal' && s.kind !== 'outside') entries.G1!.set(i, { outcome: null, reason: s.kind === 'tidak_ikut' ? s.own : null, auto: false })
  const closed = new Set<Round>()
  let g2Day: string | null = null
  const hadirAnywhere = (i: number) => Object.values(entries).some((m) => m!.get(i)?.outcome === 'hadir')
  const open = (): Round | null => (entries.G2 && !closed.has('G2') ? 'G2' : !closed.has('G1') ? 'G1' : null)
  // The word in an open gelombang: Tidak ikut by its reason; else by the fee tick, then biaya kuliah
  const word = (i: number, r: Round) => (entries[r]!.get(i)!.reason !== null ? 'tidak_ikut' : !fee[i] ? 'belum_bayar' : !lunas[i] ? 'belum_lunas' : 'terdaftar')
  const snap = (): Snap => ({
    entries: Object.entries(entries).flatMap(([r, m]) => [...m!].map(([i, e]) => `${r} ${label(i)} ${e.outcome ?? '-'} | ${e.reason ?? '-'} | ${e.auto}`)).sort(),
    closed: [...closed].sort(),
    alumni: Array.from({ length: n }, (_, i) => `${label(i)} ${alumni[i] ?? 'none'}`),
  })
  return plan.steps.map((s): Seen => {
    let answer = 'ok'
    if (s.do === 'close') {
      const rows = [...entries[s.round]!.keys()]
      const terdaftar = new Set(rows.filter((i) => word(i, s.round) === 'terdaftar'))
      if (closed.has(s.round)) answer = 'ROUND_CLOSED'
      else if (s.when === 'before' || s.when === 'noDate') answer = 'CEREMONY_NOT_PASSED'
      else if (s.ticks.some((i) => !terdaftar.has(i))) answer = 'HADIR_NOT_ALLOWED'
      else {
        // Law 1: each student's ending
        for (const i of rows) {
          const w = word(i, s.round)
          const e = entries[s.round]!.get(i)!
          entries[s.round]!.set(i, w === 'terdaftar' ? { outcome: s.ticks.includes(i) ? 'hadir' : 'tidak_hadir', reason: null, auto: false }
            : w === 'belum_bayar' ? { outcome: 'tidak_ikut', reason: BELUM_BAYAR, auto: true }
              : w === 'belum_lunas' ? { outcome: 'tidak_ikut', reason: BELUM_LUNAS, auto: true } : { outcome: 'tidak_ikut', reason: e.reason, auto: false })
        }
        closed.add(s.round)
        // Law 3: Alumni from the closing day, for the gelombang's students and every Batal wisuda, with no Status alumni
        const fromRound = rows.filter((i) => alumni[i] === null)
        const fromBatal = Array.from({ length: n }, (_, i) => i).filter((i) => batal[i] && alumni[i] === null && !rows.includes(i))
        for (const i of [...fromRound, ...fromBatal]) alumni[i] = `alumni ${CLOSING_DAY[s.round][s.when]}`
        const diwisuda = rows.filter((i) => entries[s.round]!.get(i)!.outcome === 'hadir').length
        answer = `closed ${diwisuda} ${rows.filter((i) => entries[s.round]!.get(i)!.outcome === 'tidak_hadir').length} ${rows.length - diwisuda} ${fromRound.length} ${fromBatal.length}`
      }
    } else if (s.do === 'open') {
      // Who waits joins by their final day: not Batal, never Hadir
      entries.G2 = new Map()
      g2Day = s.day
      for (const [i, st] of plan.students.entries()) if (!batal[i] && !hadirAnywhere(i) && st.laporanOn <= s.day) entries.G2.set(i, { outcome: null, reason: null, auto: false })
    } else if (s.do === 'pay') lunas[s.i] = true
    else if (s.do === 'tick') fee[s.i] = true
    else if (s.do === 'batal') {
      batal[s.i] = true
      const r = open()
      if (r) entries[r]!.delete(s.i)
    } else if (s.do === 'fix') {
      // Law 4: what Koreksi may change, on G1
      const e = entries.G1!.get(s.i)
      const from = e?.outcome
      const to = s.hadir ? 'hadir' : 'tidak_hadir'
      const automatic = !!e && e.auto && (e.reason === BELUM_BAYAR || e.reason === BELUM_LUNAS)
      if (!closed.has('G1')) answer = 'ROUND_NOT_CLOSED'
      else if (closed.has('G2')) answer = 'LATER_ROUND_CLOSED'
      else if (!e) answer = 'STUDENT_NOT_IN_ROUND'
      else if (from === to || (from === 'tidak_ikut' && (!automatic || to !== 'hadir'))) answer = 'FIX_NOT_ALLOWED'
      else if (to === 'hadir' && batal[s.i]) answer = 'BATAL_WISUDA'
      else if (to === 'hadir' && !fee[s.i]) answer = 'BELUM_BAYAR'
      else if (to === 'hadir' && from === 'tidak_ikut' && !lunas[s.i]) answer = 'BIAYA_KULIAH_BELUM_LUNAS'
      else {
        // Law 5: Hadir leaves the open gelombang; Tidak hadir waits, and joins it by the final day
        const r = open()
        if (to === 'hadir' && r) entries[r]!.delete(s.i)
        if (to === 'tidak_hadir' && r === 'G2' && defined(plan.students[s.i]).laporanOn <= g2Day!) entries.G2!.set(s.i, { outcome: null, reason: null, auto: false })
        entries.G1!.set(s.i, { outcome: to, reason: null, auto: false })
      }
    }
    return { answer, snap: snap() }
  })
}

function resolve(h: History): Plan {
  const students: Student[] = h.students.map((s) => {
    const kind = defined(KINDS[s.kind], 'kind')
    return {
      kind, ticked: s.ticked, noTotal: s.noTotal, alumni: s.alumni, own: defined(OWN_REASONS[s.own], 'reason'),
      // One waiting outside an open G1 has a laporan after its Pendaftaran tutup, or would have joined it
      laporanOn: defined(LAPORAN[kind === 'outside' ? Math.max(1, s.laporan) : s.laporan], 'laporan day'),
    }
  })
  const n = students.length
  const plan: Plan = { students, steps: [] }
  const notTerdaftar = students.findIndex((s) => s.kind !== 'terdaftar')
  if (h.early === 1 || (h.early === 3 && notTerdaftar < 0)) plan.steps.push({ do: 'close', round: 'G1', when: 'before', ticks: [] })
  if (h.early === 2) plan.steps.push({ do: 'close', round: 'G1', when: 'noDate', ticks: [] })
  if (h.early === 3 && notTerdaftar >= 0) plan.steps.push({ do: 'close', round: 'G1', when: 'after', ticks: [notTerdaftar] })
  plan.steps.push({ do: 'close', round: 'G1', when: h.exact ? 'at' : 'after', ticks: students.flatMap((s, i) => (s.kind === 'terdaftar' && s.ticked ? [i] : [])) })
  if (h.again) plan.steps.push({ do: 'close', round: 'G1', when: 'after', ticks: [] })
  if (h.g2) plan.steps.push({ do: 'open', day: defined(G2_DAYS[h.g2 - 1], 'G2 day') })
  for (const e of h.events) {
    const i = e.i % n
    if (e.k === 0) plan.steps.push({ do: 'fix', i, hadir: e.hadir })
    else if (e.k === 1) plan.steps.push({ do: 'pay', i })
    else if (e.k === 2) plan.steps.push({ do: 'tick', i })
    else {
      // Batal wisuda as its action allows it: not one already Batal or Sudah diwisuda
      const already = defined(students[i]).kind === 'batal' || plan.steps.some((s) => s.do === 'batal' && s.i === i)
      const hadir = run(plan).at(-1)!.snap.entries.some((x) => x.split(' ')[1] === label(i) && x.split(' ')[2] === 'hadir')
      if (!already && !hadir) plan.steps.push({ do: 'batal', i })
    }
  }
  if (h.closeG2 && h.g2) {
    plan.steps.push({ do: 'close', round: 'G2', when: 'after', ticks: [] })
    plan.steps.push({ do: 'fix', i: 0, hadir: true })
  }
  return plan
}

const expected = (plan: Plan): Seen[] => run(plan)

// ---- States ---------------------------------------------------------------------------------------------------------

const STATES = [
  'Hadir', 'Tidak hadir', 'Tidak ikut: belum bayar', 'Tidak ikut: belum lunas', 'Tidak ikut: own reason', 'a Batal made Alumni', 'a Status alumni kept',
  'one waiting outside not made Alumni', 'closed at the ceremony', 'closed before the ceremony', 'closed with no ceremony date', 'one not Terdaftar ticked', 'closed again', 'G2 closed',
  'Koreksi Hadir to Tidak hadir', 'Koreksi Tidak hadir to Hadir', 'Koreksi Tidak ikut to Hadir', 'Koreksi refused: the same', 'Koreksi refused: own reason',
  'Koreksi refused: own reason in closing\'s words', 'Koreksi refused: to Tidak hadir from Tidak ikut', 'Koreksi refused: BELUM_BAYAR', 'Koreksi refused: not lunas', 'Koreksi refused: Batal',
  'Koreksi refused: a later gelombang closed', 'Koreksi refused: not in the gelombang', 'Koreksi Hadir leaves the open gelombang',
  'Koreksi Tidak hadir joins the open gelombang', 'Koreksi Tidak hadir waits outside', 'lunas by the tick at closing', 'Koreksi to Hadir after the tick',
] as const

function states(plan: Plan): string[] {
  const out = new Set<string>()
  const e = expected(plan)
  for (const [k, s] of plan.steps.entries()) {
    const { answer, snap } = defined(e[k], 'expected step')
    const before = k ? defined(e[k - 1]).snap : null
    if (s.do === 'close') {
      if (answer === 'CEREMONY_NOT_PASSED') out.add(s.when === 'noDate' ? 'closed with no ceremony date' : 'closed before the ceremony')
      if (answer === 'HADIR_NOT_ALLOWED') out.add('one not Terdaftar ticked')
      if (answer === 'ROUND_CLOSED') out.add('closed again')
      if (answer.startsWith('closed')) {
        if (s.round === 'G2') out.add('G2 closed')
        for (const x of snap.entries.filter((x) => x.startsWith(`${s.round} `))) {
          if (x.includes(' hadir |')) out.add('Hadir')
          if (x.includes(' tidak_hadir |')) out.add('Tidak hadir')
          if (x.includes(BELUM_BAYAR)) out.add('Tidak ikut: belum bayar')
          if (x.endsWith(`${BELUM_LUNAS} | true`)) out.add('Tidak ikut: belum lunas')
          if (x.includes(' tidak_ikut ') && x.endsWith('| false')) out.add('Tidak ikut: own reason')
          if ((x.includes(' hadir |') || x.includes(' tidak_hadir |')) && defined(plan.students[Number(defined(x.split(' ')[1], 'student label').slice(1))]).noTotal) out.add('lunas by the tick at closing')
        }
        if (Number(answer.split(' ')[5]) > 0) out.add('a Batal made Alumni')
        if (snap.alumni.some((a) => a.endsWith(LANDBASE))) out.add('a Status alumni kept')
        if (s.when === 'at') out.add('closed at the ceremony')
        if (plan.students.some((x, i) => x.kind === 'outside' && !snap.entries.some((y) => y.startsWith(`${s.round} ${label(i)} `)) && defined(snap.alumni[i], 'alumni').endsWith('none'))) out.add('one waiting outside not made Alumni')
      }
    }
    if (s.do === 'fix') {
      const was = before!.entries.find((x) => x.startsWith(`G1 ${label(s.i)} `)) ?? ''
      const refused: Record<string, string> = {
        BELUM_BAYAR: 'Koreksi refused: BELUM_BAYAR', BIAYA_KULIAH_BELUM_LUNAS: 'Koreksi refused: not lunas', BATAL_WISUDA: 'Koreksi refused: Batal',
        LATER_ROUND_CLOSED: 'Koreksi refused: a later gelombang closed', STUDENT_NOT_IN_ROUND: 'Koreksi refused: not in the gelombang',
      }
      if (refused[answer]) out.add(refused[answer])
      if (answer === 'FIX_NOT_ALLOWED') {
        const own = was.includes(' tidak_ikut ') && was.endsWith('| false')
        out.add(own ? (was.includes(BELUM_LUNAS) ? 'Koreksi refused: own reason in closing\'s words' : 'Koreksi refused: own reason') : was.includes(' tidak_ikut ') ? 'Koreksi refused: to Tidak hadir from Tidak ikut' : 'Koreksi refused: the same')
      }
      if (answer === 'ok') {
        const inOpen = (x: Snap) => x.entries.some((y) => y.startsWith(`G2 ${label(s.i)} - `))
        if (s.hadir) out.add(was.includes(' tidak_ikut ') ? 'Koreksi Tidak ikut to Hadir' : 'Koreksi Tidak hadir to Hadir')
        if (s.hadir && was.endsWith(`${BELUM_LUNAS} | true`) && defined(plan.students[s.i]).noTotal) out.add('Koreksi to Hadir after the tick')
        else out.add('Koreksi Hadir to Tidak hadir')
        if (s.hadir && inOpen(before!)) out.add('Koreksi Hadir leaves the open gelombang')
        if (!s.hadir) out.add(inOpen(snap) ? 'Koreksi Tidak hadir joins the open gelombang' : 'Koreksi Tidak hadir waits outside')
      }
    }
  }
  return [...out]
}

// ---- Constructed histories ----------------------------------------------------------------------------------------

const st = (kind: Kind, o: Partial<StudentH> = {}): StudentH => ({ kind: KINDS.indexOf(kind), ticked: false, noTotal: false, alumni: false, laporan: 0, own: 0, ...o })
const fix = (i: number, hadir: boolean): EventH => ({ k: 0, i, hadir })
const pay = (i: number): EventH => ({ k: 1, i, hadir: false })
const tick = (i: number): EventH => ({ k: 2, i, hadir: false })
const batalOf = (i: number): EventH => ({ k: 3, i, hadir: false })

const constructed: { name: string; enters: string[]; build: () => History }[] = [
  // The probe: every word at closing, a refused tick, a second close, G2 until 1 August, each kind of Koreksi, G2 closing
  { name: 'the probe', enters: ['Hadir', 'Tidak hadir', 'Tidak ikut: belum bayar', 'Tidak ikut: belum lunas', 'Tidak ikut: own reason', 'a Batal made Alumni', 'a Status alumni kept',
    'one not Terdaftar ticked', 'closed again', 'G2 closed', 'Koreksi Hadir to Tidak hadir', 'Koreksi Tidak hadir to Hadir', 'Koreksi Tidak ikut to Hadir', 'Koreksi refused: the same',
    'Koreksi refused: own reason', 'Koreksi refused: to Tidak hadir from Tidak ikut', 'Koreksi refused: BELUM_BAYAR', 'Koreksi refused: not lunas', 'Koreksi refused: a later gelombang closed',
    'Koreksi refused: not in the gelombang', 'Koreksi Hadir leaves the open gelombang', 'Koreksi Tidak hadir joins the open gelombang'],
  build: () => ({
    students: [st('terdaftar', { ticked: true }), st('terdaftar'), st('belum_bayar'), st('belum_lunas'), st('tidak_ikut', { alumni: true }), st('batal')],
    early: 3, exact: false, again: true, g2: 2,
    events: [fix(0, false), fix(1, true), fix(2, false), fix(2, true), tick(2), fix(2, true), fix(3, true), pay(3), fix(3, true), fix(4, true), fix(0, false), fix(5, true)],
    closeG2: true,
  }) },
  // SAK-111: no Total bayar at kasir. One ticked Lunas, dikonfirmasi keuangan before closing, Hadir; one not, Tidak ikut
  // belum lunas, its Koreksi refused, then ticked, then taken
  { name: 'lunas by the tick', enters: ['lunas by the tick at closing', 'Hadir', 'Tidak ikut: belum lunas', 'Koreksi refused: not lunas', 'Koreksi to Hadir after the tick', 'Koreksi Tidak ikut to Hadir'],
    build: () => ({ students: [st('terdaftar', { ticked: true, noTotal: true }), st('belum_lunas', { noTotal: true })], early: 0, exact: false, again: false, g2: 0, events: [fix(1, true), pay(1), fix(1, true)], closeG2: false }) },
  // No ceremony date first; G2 until 1 May, which a laporan of 1 August misses; Batal wisuda, then Koreksi to Hadir
  { name: 'no date, Batal', enters: ['closed with no ceremony date', 'Koreksi refused: Batal', 'Koreksi Tidak hadir waits outside', 'Koreksi Tidak hadir to Hadir', 'Koreksi Hadir to Tidak hadir'],
    build: () => ({ students: [st('terdaftar', { laporan: 2 }), st('terdaftar')], early: 2, exact: false, again: false, g2: 1, events: [batalOf(1), fix(1, true), fix(0, true), fix(0, false)], closeG2: false }) },
  // Closing before the ceremony
  { name: 'before the ceremony', enters: ['closed before the ceremony', 'Hadir'],
    build: () => ({ students: [st('terdaftar', { ticked: true })], early: 1, exact: false, again: false, g2: 0, events: [], closeG2: false }) },
  // At the ceremony's very moment, with one waiting outside G1 and a reason in closing's words typed by staff
  { name: 'at the ceremony', enters: ['closed at the ceremony', 'one waiting outside not made Alumni', 'Tidak ikut: own reason', 'Koreksi refused: own reason in closing\'s words'],
    build: () => ({ students: [st('outside', { laporan: 2 }), st('tidak_ikut', { own: 1 })], early: 0, exact: true, again: false, g2: 0, events: [fix(1, true)], closeG2: false }) },
]

// ---- Driver ---------------------------------------------------------------------------------------------------------

const ROLLBACK = Symbol('rollback')
const letters = (k: number) => Array.from({ length: k }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const key = letters(5)
  try {
    await db.transaction(async (tx) => {
      // The rounds lock first, as every wisuda write takes it; then the wisuda tables are this history's alone
      await lockRounds(tx)
      await tx.delete(wisudaEntries)
      await tx.delete(wisudaRecords)
      await tx.delete(graduationRounds)
      const noDate = plan.steps.some((s) => s.do === 'close' && s.when === 'noDate')
      const rounds: Record<string, Round> = {}
      const { id: g1 } = firstRow(await tx.insert(graduationRounds).values({ name: `G1 ${key}`, registrationClosesOn: G1_DAY, paymentInstructions: 'Oracle', ceremonyAt: noDate ? null : G1_CEREMONY }).returning({ id: graduationRounds.id }))
      rounds[g1] = 'G1'
      const ids: Record<Round, string | null> = { G1: g1, G2: null }
      const { id: jurusanId } = firstRow(await tx.insert(jurusan).values({ code: key, name: `Oracle ${key}` }).returning({ id: jurusan.id }))
      const user = async (name: string) => defined((await tx.insert(users).values({ name, email: `${randomUUID()}@oracle.test`, passwordHash: 'x', phone: '081234567890' }).returning({ id: users.id }))[0]).id
      const actor = { id: await user(`${key} Staf`), ip: null }
      const dosen = await user(`${key} Dosen`)
      const { id: partnerId } = firstRow(await tx.insert(partners).values({ name: `Hotel ${key}`, type: 'hotel', startDate: '2025-01-01', endDate: '2027-12-31' }).returning({ id: partners.id }))
      const profiles: string[] = []
      const studentIds: string[] = []
      const records: string[] = []
      const at = (list: string[], i: number) => defined(list[i], `student ${label(i)}`)
      const now = new Date()
      for (const [i, s] of plan.students.entries()) {
        const { id: studentId } = firstRow(await tx.insert(students).values({ userId: await user(`${key} Mahasiswa ${i}`), nim: `W${key}${i}`, gender: 'l', totalFee: s.noTotal ? null : 1_000_000, paidAmount: s.noTotal ? null : s.kind === 'belum_lunas' ? 500_000 : 1_000_000 }).returning({ id: students.id }))
        const { id } = firstRow(await tx.insert(studentProfiles).values({ studentId, jurusanId, level: 'd2', intakeYear: 2024, intakeWave: 'reguler', angkatan: 24 }).returning({ id: studentProfiles.id }))
        const magangId = await insertMagang(tx, { profileId: id, supervisorId: dosen, partnerId, startedOn: '2025-09-01', endedOn: s.laporanOn, endedAs: 'kembali' })
        await tx.update(magang).set({ laporanDriveId: `d-${key}-${i}`, laporanName: 'laporan.pdf', laporanReceivedOn: s.laporanOn, laporanReceivedAt: new Date(`${s.laporanOn}T10:00:00+08:00`) }).where(eq(magang.id, magangId))
        await firstPeriod(tx, id, studentId, { status: 'lulus', startedOn: '2025-12-01', reason: null, magangId: null })
        // With no Total bayar, lunas is the tick (SAK-111)
        if (s.noTotal && s.kind !== 'belum_lunas') await tx.update(studentProfiles).set({ lunasConfirmedAt: now, lunasConfirmedBy: actor.id }).where(eq(studentProfiles.id, id))
        // A Status alumni needs Lulus first
        if (s.alumni) await tx.update(studentProfiles).set({ alumniStatus: 'landbase', alumniSince: '2026-01-15', workplace: 'Hotel A' }).where(eq(studentProfiles.id, id))
        const feePaid = s.kind === 'terdaftar' || s.kind === 'belum_lunas' || s.kind === 'tidak_ikut'
        const { id: recordId } = firstRow(await tx.insert(wisudaRecords).values({ studentProfileId: id, lulusVia: 'luluskan', feePaidAt: feePaid ? now : null, ...(s.kind === 'batal' && { batalReason: 'Oracle', batalAt: now }) }).returning({ id: wisudaRecords.id }))
        if (s.kind !== 'batal' && s.kind !== 'outside') await tx.insert(wisudaEntries).values({ roundId: g1, studentProfileId: id, joinedAt: now, tidakIkutReason: s.kind === 'tidak_ikut' ? s.own : null })
        profiles.push(id)
        studentIds.push(studentId)
        records.push(recordId)
      }
      const snap = async (): Promise<Snap> => {
        const entries = await tx.select().from(wisudaEntries).where(inArray(wisudaEntries.studentProfileId, profiles))
        const closedRows = await tx.select({ id: graduationRounds.id }).from(graduationRounds).where(isNotNull(graduationRounds.closedAt))
        const al = await tx.select({ id: studentProfiles.id, status: studentProfiles.alumniStatus, since: studentProfiles.alumniSince }).from(studentProfiles).where(inArray(studentProfiles.id, profiles))
        const byId = new Map(al.map((a) => [a.id, a]))
        return {
          entries: entries.map((e) => `${rounds[e.roundId] ?? 'another'} ${label(profiles.indexOf(e.studentProfileId))} ${e.outcome ?? '-'} | ${e.tidakIkutReason ?? '-'} | ${e.tidakIkutAuto}`).sort(),
          closed: closedRows.map((r) => rounds[r.id] ?? 'another').sort(),
          alumni: profiles.map((p, i) => {
            const a = byId.get(p)!
            return `${label(i)} ${a.status ? `${a.status} ${a.since}` : 'none'}`
          }),
        }
      }
      const step = async (f: (t: DbOrTx) => Promise<string>): Promise<string> => {
        try {
          return await tx.transaction(f)
        } catch (error) {
          return error instanceof AppError ? error.code : String(error)
        }
      }
      const seen: Seen[] = []
      for (const s of plan.steps) {
        const answer = await step(async (t) => {
          if (s.do === 'close') {
            const c = await closeRoundIn(t, ids[s.round]!, { hadir: s.ticks.map((i) => at(records, i)) }, actor, AT[s.round][s.when === 'noDate' ? 'before' : s.when])
            return `closed ${c.diwisuda} ${c.tidakHadir} ${c.menunggu} ${c.alumni} ${c.alumniBatal}`
          }
          if (s.do === 'open') {
            const { id } = await createRoundIn(t, { name: `G2 ${key}`, registrationClosesOn: s.day, paymentInstructions: 'Oracle', ceremonyAt: G2_CEREMONY }, actor)
            ids.G2 = id
            rounds[id] = 'G2'
            return 'ok'
          }
          if (s.do === 'fix') {
            await fixAttendanceIn(t, g1, { id: at(records, s.i), hadir: s.hadir, reason: 'Oracle' }, actor)
            return 'ok'
          }
          // As the actions write them: biaya kuliah paid in full at kasir, or with no Total bayar the tick Lunas, dikonfirmasi
          // keuangan (SAK-111); the fee ticked; Batal wisuda, out of the open gelombang
          if (s.do === 'pay' && defined(plan.students[s.i]).noTotal) await t.update(studentProfiles).set({ lunasConfirmedAt: new Date(), lunasConfirmedBy: actor.id }).where(eq(studentProfiles.id, at(profiles, s.i)))
          else if (s.do === 'pay') await t.update(students).set({ paidAmount: 1_000_000 }).where(eq(students.id, at(studentIds, s.i)))
          if (s.do === 'tick') await t.update(wisudaRecords).set({ feePaidAt: new Date() }).where(eq(wisudaRecords.id, at(records, s.i)))
          if (s.do === 'batal') {
            await t.update(wisudaRecords).set({ batalReason: 'Oracle', batalAt: new Date() }).where(eq(wisudaRecords.id, at(records, s.i)))
            const openId = Object.keys(rounds).find((id) => !seen.at(-1)?.snap.closed.includes(defined(rounds[id])))
            if (openId) await t.delete(wisudaEntries).where(and(eq(wisudaEntries.roundId, openId), eq(wisudaEntries.studentProfileId, at(profiles, s.i))))
          }
          return 'ok'
        })
        // The ceremony date written once the close without one was refused
        if (s.do === 'close' && s.when === 'noDate') await tx.update(graduationRounds).set({ ceremonyAt: G1_CEREMONY }).where(eq(graduationRounds.id, g1))
        seen.push({ answer, snap: await snap() })
      }
      observe('steps', seen)
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

// ---- Laws ---------------------------------------------------------------------------------------------------------

const value = (trace: ReadonlyArray<Observation>, checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value
const replace = (trace: ReadonlyArray<Observation>, checkpoint: string, f: (v: never) => unknown) => trace.map((o) => (o.checkpoint === checkpoint ? { ...o, value: f(o.value as never) } : o))
const seenOf = (trace: ReadonlyArray<Observation>) => (value(trace, 'steps') ?? []) as Seen[]
/** One step's observation, changed: for calibrations */
const at = (k: number, f: (s: Seen) => Seen) => (trace: ReadonlyArray<Observation>) => replace(trace, 'steps', (s: Seen[]) => s.map((x, j) => (j === k ? f(x) : x)))
/** The steps of one kind, with each side's projection; `which` picks the steps by the model's answer */
const steps = (plan: Plan, e: Seen[], seen: Seen[], kind: Step['do'], which: (answer: string) => boolean, project: (s: Seen, step: Step) => unknown) => {
  const ks = plan.steps.flatMap((s, k) => (s.do === kind && which(defined(e[k]).answer) ? [k] : []))
  return { seen: ks.map((k) => ({ step: k, ...(seen[k] ? (project(seen[k], defined(plan.steps[k])) as object) : { missing: true }) })), expected: ks.map((k) => ({ step: k, ...(project(defined(e[k]), defined(plan.steps[k])) as object) })) }
}
const closedOk = (a: string) => a.startsWith('closed')
const roundOf = (s: Step) => (s.do === 'close' ? s.round : 'G1')
const openEntries = (s: Seen) => s.snap.entries.filter((x) => !s.snap.closed.includes(defined(x.split(' ')[0])))

const histories = { arbitrary: history, states: [...STATES], runs: 50, fixedSeeds: [1], bases: 1, constructed }
const AUTHORITY = 'Spec 2026-11-18 §6.4; attendance.ts closeRound and fixAttendance (the owner, 2026-11-18 and 2026-12-09); test/graduation-attendance.test.ts; decision by dharmawipraja (GitHub dharmawipraja), 2026-12-12, adopting laws 1–5 as proposed.'
const LIMITS = 'Up to six D2 students of one jurusan, two gelombangs; kasir not asked (the stored figures decide); the attendance sheet, audit rows and concurrent writers are the suite\'s.'
const ENDING = 'how each student ends'
const CLOSE_REFUSED = 'closing refused'
const ALUMNI = 'Alumni'
const FIX = 'what Koreksi can change'
const WHERE = 'where Koreksi sends the student'

oracleProperty<History, Seen[], Plan>({
  id: 'attendance.ending',
  owns: ['src/modules/graduation/attendance.ts#closeRoundIn'],
  law: {
    statement: 'For every gelombang closed after its ceremony, each student in it ends as: Terdaftar and ticked, Hadir; Terdaftar not ticked, Tidak hadir; Belum bayar, Tidak ikut "belum bayar biaya wisuda", written by closing; Belum lunas, Tidak ikut "biaya kuliah belum lunas", written by closing; Tidak ikut, with their own reason. The gelombang is closed.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => {
    const d = steps(plan, e, seenOf(trace), 'close', closedOk, (s, st) => ({ closed: closedOk(s.answer) ? 'closed' : s.answer, entries: s.snap.entries.filter((x) => x.startsWith(`${roundOf(st)} `)), shut: s.snap.closed }))
    return differs('ending', ENDING, d.seen, d.expected, 'another ending, or the gelombang not closed') ?? pass
  },
  calibrations: [{
    name: 'Belum lunas ends Tidak hadir', law: ENDING, history: { constructed: 'the probe' },
    corrupt: at(1, (s) => ({ ...s, snap: { ...s.snap, entries: s.snap.entries.map((x) => (x.startsWith('G1 S3 ') ? 'G1 S3 tidak_hadir | - | false' : x)) } })),
  }],
})

oracleProperty<History, Seen[], Plan>({
  id: 'attendance.closeRefused',
  owns: ['src/modules/graduation/attendance.ts#closeRoundIn'],
  law: {
    statement: 'For every close before the ceremony or with no ceremony date (CEREMONY_NOT_PASSED), ticking anyone not Terdaftar (HADIR_NOT_ALLOWED), or of a closed gelombang (ROUND_CLOSED), it is refused, and nothing changes.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => {
    const d = steps(plan, e, seenOf(trace), 'close', (a) => !closedOk(a), (s) => s)
    return differs('close refused', CLOSE_REFUSED, d.seen, d.expected, 'a close not refused, another refusal, or something changed') ?? pass
  },
  calibrations: [{
    name: 'a non-Terdaftar tick goes through', law: CLOSE_REFUSED, history: { constructed: 'the probe' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => s.map((x, j) => (j === 0 ? s[1] : x))),
  }],
})

oracleProperty<History, Seen[], Plan>({
  id: 'attendance.alumni',
  owns: ['src/modules/graduation/attendance.ts#closeRoundIn'],
  law: {
    statement: 'For every gelombang closed, every student of it and every Batal wisuda student with no Status alumni becomes Alumni from the closing day (WITA); one with a Status alumni keeps it; the counts it reports are what happened.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => {
    const d = steps(plan, e, seenOf(trace), 'close', closedOk, (s) => ({ answer: s.answer, alumni: s.snap.alumni }))
    return differs('alumni', ALUMNI, d.seen, d.expected, 'another Status alumni, or other counts') ?? pass
  },
  calibrations: [{
    name: 'a Status alumni overwritten', law: ALUMNI, history: { constructed: 'the probe' },
    corrupt: at(1, (s) => ({ ...s, snap: { ...s.snap, alumni: s.snap.alumni.map((x) => (x.startsWith('S4 ') ? 'S4 alumni 2026-04-11' : x)) } })),
  }],
})

oracleProperty<History, Seen[], Plan>({
  id: 'attendance.fix',
  owns: ['src/modules/graduation/attendance.ts#fixAttendanceIn'],
  law: {
    statement: 'For every Koreksi kehadiran, it flips Hadir and Tidak hadir, and turns a Tidak ikut closing wrote into Hadir only, with the fee ticked (BELUM_BAYAR) and biaya kuliah lunas (BIAYA_KULIAH_BELUM_LUNAS); a Tidak ikut with the student\'s own reason, the same outcome (FIX_NOT_ALLOWED), Hadir while Batal wisuda (BATAL_WISUDA), and any correction once a later gelombang has closed (LATER_ROUND_CLOSED) are refused, and a refusal changes nothing.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => {
    // A refusal changes nothing: all of what holds; a correction: its gelombang's entries
    const refusedAt = new Set(plan.steps.flatMap((s, k) => (s.do === 'fix' && defined(e[k]).answer !== 'ok' ? [k] : [])))
    const d = steps(plan, e, seenOf(trace), 'fix', () => true, (s) => ({ answer: s.answer, entries: s.snap.entries.filter((x) => x.startsWith('G1 ')) }))
    const all = steps(plan, e, seenOf(trace), 'fix', (a) => a !== 'ok', (s) => s)
    return differs('Koreksi', FIX, d.seen, d.expected, 'another answer, or another outcome') ?? (refusedAt.size ? differs('Koreksi refused', FIX, all.seen, all.expected, 'a refusal that changed something') : undefined) ?? pass
  },
  calibrations: [{
    name: 'an automatic Tidak ikut made Tidak hadir', law: FIX, history: { constructed: 'the probe' },
    corrupt: at(6, (s) => ({ answer: 'ok', snap: { ...s.snap, entries: s.snap.entries.map((x) => (x.startsWith('G1 S2 ') ? 'G1 S2 tidak_hadir | - | false' : x)) } })),
  }],
})

oracleProperty<History, Seen[], Plan>({
  id: 'attendance.where',
  owns: ['src/modules/graduation/attendance.ts#fixAttendanceIn'],
  law: {
    statement: 'For every Koreksi kehadiran made, Hadir takes the student out of the open gelombang; Tidak hadir makes them wait, joining the open gelombang when its Pendaftaran tutup reaches their final day; Status alumni doesn\'t change.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => {
    const d = steps(plan, e, seenOf(trace), 'fix', (a) => a === 'ok', (s) => ({ open: openEntries(s), alumni: s.snap.alumni }))
    return differs('Koreksi where', WHERE, d.seen, d.expected, 'another open gelombang, or Status alumni changed') ?? pass
  },
  calibrations: [{
    name: 'a Tidak hadir left waiting outside', law: WHERE, history: { constructed: 'the probe' },
    corrupt: at(4, (s) => ({ ...s, snap: { ...s.snap, entries: s.snap.entries.filter((x) => !x.startsWith('G2 S0 ')) } })),
  }],
})
