/*
This oracle owns the No Sertifikat running count: the number a transkrip download gives an entry
(`assignCertificateNumber`), Tarik kembali nomor (`takeBackCertificateIn`), and saving the count in Pengaturan
(`updateSettingsIn`), over any sequence of the three. It owns those three in src/modules/settings/service.ts.

```ts
await assignCertificateNumber(tx, id, (n) => `${n}/…`) // → the count's number the first time, and the count goes up by one; then the same number and text for good
await takeBackCertificateIn(tx, shown, actor) // → the highest number goes back and the count steps back to it, when it is `shown`; else refused, nothing changes
await updateSettingsIn(tx, { …, nextCertificateNumber: c }, actor) // → saved, unless a number in use is c or above: NOMOR_SERTIFIKAT_TERPAKAI
// → never two entries with one number, and the count above every number held
```

Why does an entry that gave its number back get a different one at its next download, while one that kept its number
prints the text of its first download even after its angkatan changed? Because a number is the entry's for good once
given (its text with it), and only Tarik kembali takes one back: the highest, so the count steps back without a gap,
and the next download, by anyone, takes it.

Two parts decide it. The count: the number the next first download takes. The numbers held: each entry's number and the
text it was given with.

The laws (owner, 2026-12-08, in settings/service.ts; test/settings.test.ts):
1. Given once, kept: an entry's first download gives it the count, and the count goes up by one; every later download
   gives the same number and text, whatever the text would be now.
2. Never two: after every step, no two entries hold one number, and the count is above every number held.
3. Tarik kembali takes back only the highest number held, and only when it is the number the page showed: that entry
   loses its number and text, and the count steps back to it. Otherwise nothing changes: TIDAK_ADA_NOMOR with none
   held, NOMOR_TERAKHIR_BERUBAH when the page's number is not the highest.
4. Pengaturan: a count at or below a number in use is refused with NOMOR_SERTIFIKAT_TERPAKAI and changes nothing; any
   other is saved.

How the oracle knows. Each history is up to four entries and up to ten steps from a starting count: a download of one
entry with one of two texts, a Tarik kembali naming the highest number, one below it or the count, and a count saved at
the highest, one above it, one below it or well above. The page's number and the count saved are chosen against the
plan's own numbers, so the edges come up often. The driver clears every number in a transaction (the suite may leave
some), runs each step on a savepoint, reads after each one the count and the numbers its entries hold, and rolls back.
The model is the count and the numbers held, stepped by the plan.

Limits. The download's own refusals before a number is given (not Lulus, Pengaturan never saved, a transkrip with a
nilai missing) are the suite's (test/student-documents.test.ts); here the download is the number it gives. Concurrent
writers are test/settings.test.ts's and test/races.test.ts's. The text a download would print is given by the history,
not formatted (certificateLabel has its own tests).
*/
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
import { isNotNull, or } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { appSettings } from './schema.ts'
import { assignCertificateNumber, takeBackCertificateIn, updateSettingsIn } from './service.ts'
import { firstRow } from '../../lib/rows.ts'
import { defined } from '../../lib/test-support.ts'

// ---- Histories --------------------------------------------------------------------------------------------------

const STARTS = [1, 5, 40] as const
const TEXTS = ['a', 'b'] as const
// k: 0 a download of entry `a` with text `b`; 1 Tarik kembali showing `a` (0 the highest, 1 one below it, 2 the count);
// 2 a count saved at `a` (0 the highest, 1 one above it, 2 one below it, 3 the count plus five)
const step = fc.record({ k: fc.integer({ min: 0, max: 2 }), a: fc.integer({ min: 0, max: 3 }), b: fc.integer({ min: 0, max: 1 }) })
const history = fc.record({ start: fc.integer({ min: 0, max: STARTS.length - 1 }), entries: fc.integer({ min: 1, max: 4 }), steps: fc.array(step, { maxLength: 10 }) })
type StepH = { k: number; a: number; b: number }
type History = { start: number; entries: number; steps: StepH[] }

// ---- Plan and model -----------------------------------------------------------------------------------------------

type Step = { do: 'download'; entry: number; text: string } | { do: 'takeBack'; shown: number } | { do: 'setCount'; to: number }
type Plan = { start: number; entries: number; steps: Step[] }
// The count and the numbers held, by entry label: `${n} ${text}`
type State = { count: number; held: Record<string, string> }
type Answer = { number: number; label: string } | { next: number; last: number | null } | { error: string }
type Expected = { answer: Answer; state: State }[]

const label = (e: number) => `E${e}`
const highestOf = (held: Map<number, { n: number; text: string }>) => Math.max(0, ...[...held.values()].map((h) => h.n))

/** The plan's steps, run on the model's count and numbers held: the step's answer and the state after it */
function run(start: number, steps: Step[]): Expected {
  let count = start
  const held = new Map<number, { n: number; text: string }>()
  const state = (): State => ({ count, held: Object.fromEntries([...held].sort(([a], [b]) => a - b).map(([e, h]) => [label(e), `${h.n} ${h.text}`])) })
  return steps.map((s) => {
    let answer: Answer
    if (s.do === 'download') {
      // Law 1: the first download takes the count; later ones keep what was given
      if (!held.has(s.entry)) held.set(s.entry, { n: count, text: `${count}/${s.text}` }), count++
      const h = held.get(s.entry)!
      answer = { number: h.n, label: h.text }
    } else if (s.do === 'takeBack') {
      // Law 3: the highest only, and only the one the page showed
      const highest = highestOf(held)
      if (!held.size) answer = { error: 'TIDAK_ADA_NOMOR' }
      else if (highest !== s.shown) answer = { error: 'NOMOR_TERAKHIR_BERUBAH' }
      else {
        held.delete([...held].find(([, h]) => h.n === highest)![0])
        count = highest
        answer = { next: count, last: held.size ? highestOf(held) : null }
      }
    } else if (held.size && highestOf(held) >= s.to) answer = { error: 'NOMOR_SERTIFIKAT_TERPAKAI' } // Law 4
    else {
      count = s.to
      answer = { next: count, last: held.size ? highestOf(held) : null }
    }
    return { answer, state: state() }
  })
}

/** The abstract steps made concrete against the plan's own numbers, so the edges come up often */
function resolve(h: History): Plan {
  const start = defined(STARTS[h.start])
  const steps: Step[] = []
  for (const s of h.steps) {
    const before = run(start, steps).at(-1)?.state ?? { count: start, held: {} }
    const highest = Math.max(0, ...Object.values(before.held).map((v) => Number(v.split(' ')[0])))
    if (s.k === 0) steps.push({ do: 'download', entry: s.a % h.entries, text: defined(TEXTS[s.b], 'text') })
    else if (s.k === 1) steps.push({ do: 'takeBack', shown: defined([highest, Math.max(1, highest - 1), before.count][s.a % 3], 'shown') })
    else steps.push({ do: 'setCount', to: defined([Math.max(1, highest), highest + 1, Math.max(1, highest - 1), before.count + 5][s.a], 'count') })
  }
  return { start, entries: h.entries, steps }
}

const expected = (plan: Plan): Expected => run(plan.start, plan.steps)

// ---- States ---------------------------------------------------------------------------------------------------------

const STATES = [
  'a first download', 'a download kept', 'a kept text not the one it would get now', 'Tarik kembali the highest', 'Tarik kembali refused: not the highest',
  'Tarik kembali refused: none held', 'a number given again after Tarik kembali', 'a count refused at the highest', 'a count refused below the highest',
  'a count saved just above the highest', 'a count saved well above', 'a count lowered', 'several entries numbered',
] as const

function states(plan: Plan): string[] {
  const out = new Set<string>()
  const e = expected(plan)
  const given = new Map<number, string>()
  const takenBack = new Set<number>()
  for (const [k, s] of plan.steps.entries()) {
    const before = k ? defined(e[k - 1]).state : { count: plan.start, held: {} as Record<string, string> }
    const a = defined(e[k]).answer
    const highest = Math.max(0, ...Object.values(before.held).map((v) => Number(v.split(' ')[0])))
    if (s.do === 'download' && 'number' in a) {
      if (before.held[label(s.entry)] === undefined) {
        out.add('a first download')
        if (takenBack.has(a.number)) out.add('a number given again after Tarik kembali')
        given.set(a.number, label(s.entry))
      } else {
        out.add('a download kept')
        if (a.label !== `${a.number}/${s.text}`) out.add('a kept text not the one it would get now')
      }
    }
    if (s.do === 'takeBack') {
      if ('next' in a) {
        out.add('Tarik kembali the highest')
        takenBack.add(a.next)
      } else if ('error' in a) out.add(a.error === 'TIDAK_ADA_NOMOR' ? 'Tarik kembali refused: none held' : 'Tarik kembali refused: not the highest')
    }
    if (s.do === 'setCount') {
      if ('error' in a) out.add(s.to === highest ? 'a count refused at the highest' : 'a count refused below the highest')
      else {
        if (s.to === highest + 1 && highest > 0) out.add('a count saved just above the highest')
        if (s.to > highest + 1) out.add('a count saved well above')
        if (s.to < before.count) out.add('a count lowered')
      }
    }
    if (Object.keys(defined(e[k]).state.held).length > 1) out.add('several entries numbered')
  }
  return [...out]
}

// ---- Constructed histories ----------------------------------------------------------------------------------------

const D = (entry: number, text = 0): StepH => ({ k: 0, a: entry, b: text })
const T = (shown: 0 | 1 | 2): StepH => ({ k: 1, a: shown, b: 0 })
const C = (to: 0 | 1 | 2 | 3): StepH => ({ k: 2, a: to, b: 0 })

const constructed: { name: string; enters: string[]; build: () => History }[] = [
  // The probe's run, from a count of 5: two numbered, a refused and an accepted Tarik kembali, counts refused and saved,
  // the number given again, a kept text
  { name: 'the probe', enters: ['a first download', 'several entries numbered', 'Tarik kembali refused: not the highest', 'Tarik kembali the highest',
    'a count refused below the highest', 'a count saved just above the highest', 'a number given again after Tarik kembali', 'a download kept', 'a kept text not the one it would get now'],
  build: () => ({ start: 1, entries: 3, steps: [D(0), D(1), T(1), T(0), C(2), C(1), D(2), D(1, 1), D(0, 1), T(0)] }) },
  // Nothing held yet; a count refused at the highest, saved well above, then lowered to just above it
  { name: 'empty and at the highest', enters: ['Tarik kembali refused: none held', 'a count refused at the highest', 'a count saved well above', 'a count lowered', 'a count saved just above the highest'],
    build: () => ({ start: 0, entries: 1, steps: [T(0), D(0), C(0), C(3), C(1)] }) },
]

// ---- Driver ---------------------------------------------------------------------------------------------------------

const ROLLBACK = Symbol('rollback')
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')
const PENGATURAN = {
  schoolNameId: 'Sekolah Oracle', schoolShortName: 'SPI', schoolNameEn: 'Oracle School', licenseNumber: '1/2/3', city: 'Denpasar', directorName: 'Direktur',
  headOfEducationName: 'Kepala', jurusanLabel: 'Perhotelan', programNameD1: 'Satu', programNameD2: 'Dua', programNameD3: 'Tiga',
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const key = letters(5)
  try {
    await db.transaction(async (tx) => {
      // The settings row first, the order every No Sertifikat writer takes; then every number is this history's alone
      await tx.insert(appSettings).values({}).onConflictDoNothing()
      await tx.select({ id: appSettings.id }).from(appSettings).for('update')
      await tx.update(studentProfiles).set({ certificateNumber: null, certificateLabel: null }).where(or(isNotNull(studentProfiles.certificateNumber), isNotNull(studentProfiles.certificateLabel)))
      await tx.update(appSettings).set({ nextCertificateNumber: plan.start })
      const { id: jurusanId } = firstRow(await tx.insert(jurusan).values({ code: key, name: `Oracle ${key}` }).returning({ id: jurusan.id }))
      const user = async (name: string) => defined((await tx.insert(users).values({ name, email: `${randomUUID()}@oracle.test`, passwordHash: 'x', phone: '081234567890' }).returning({ id: users.id }))[0]).id
      const actor = { id: await user(`${key} Admin`), ip: null }
      const ids: string[] = []
      for (let e = 0; e < plan.entries; e++) {
        const { id: studentId } = firstRow(await tx.insert(students).values({ userId: await user(`${key} Mahasiswa ${e}`), nim: `N${key}${e}`, gender: 'l' }).returning({ id: students.id }))
        ids.push(defined((await tx.insert(studentProfiles).values({ studentId, jurusanId, level: 'd2', intakeYear: 2024, intakeWave: 'reguler', angkatan: 24 }).returning({ id: studentProfiles.id }))[0]).id)
      }
      const state = async (): Promise<State> => {
        const { count } = firstRow(await tx.select({ count: appSettings.nextCertificateNumber }).from(appSettings))
        // Every entry with a number or a text: a text left behind without its number shows as `null <text>`. One outside this
        // history would be one the clearing missed, or one production put there
        const rows = await tx.select({ id: studentProfiles.id, n: studentProfiles.certificateNumber, text: studentProfiles.certificateLabel }).from(studentProfiles)
          .where(or(isNotNull(studentProfiles.certificateNumber), isNotNull(studentProfiles.certificateLabel)))
        return { count, held: Object.fromEntries(rows.map((r): [string, string] => [ids.includes(r.id) ? label(ids.indexOf(r.id)) : `stray ${r.id}`, `${r.n} ${r.text}`]).sort(([a], [b]) => (a < b ? -1 : 1))) }
      }
      const at = async (f: (s: DbOrTx) => Promise<Answer>): Promise<Answer> => {
        try {
          return await tx.transaction(f)
        } catch (error) {
          return { error: error instanceof AppError ? error.code : String(error) }
        }
      }
      const seen: { answer: Answer; state: State }[] = []
      for (const s of plan.steps) {
        const answer = await at(async (t): Promise<Answer> => {
          if (s.do === 'download') return assignCertificateNumber(t, defined(ids[s.entry]), (n) => `${n}/${s.text}`)
          const r = s.do === 'takeBack' ? await takeBackCertificateIn(t, s.shown, actor) : await updateSettingsIn(t, { ...PENGATURAN, nextCertificateNumber: s.to }, actor)
          return { next: r.nextCertificateNumber, last: r.lastCertificate?.number ?? null }
        })
        seen.push({ answer, state: await state() })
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
type Seen = { answer: Answer; state: State }
const seenOf = (trace: ReadonlyArray<Observation>) => (value(trace, 'steps') ?? []) as Seen[]
/** The observed and expected steps of one kind, by their place in the plan */
const of = (plan: Plan, kind: Step['do'], steps: Seen[] | Expected) => plan.steps.flatMap((s, k) => (s.do === kind ? [{ step: k, ...steps[k] }] : []))

const histories = { arbitrary: history, states: [...STATES], runs: 60, fixedSeeds: [1], bases: 1, constructed }
const AUTHORITY = 'Owner, 2026-12-08 (settings/service.ts: assignCertificateNumber, takeBackCertificate, updateSettings); test/settings.test.ts; decision by dharmawipraja (GitHub dharmawipraja), 2026-12-12, adopting it as this law.'
const LIMITS = 'Up to four entries and ten steps from a count of 1, 5 or 40; the download is the number it gives, its own refusals before it are the suite\'s; no concurrent writer; the text is the history\'s, not certificateLabel\'s.'
const GIVEN = 'given once, kept'
const NEVER_TWO = 'never two'
const TAKE_BACK = 'Tarik kembali'
const COUNT = 'Pengaturan'

oracleProperty<History, Expected, Plan>({
  id: 'nomor.given',
  owns: ['src/modules/settings/service.ts#assignCertificateNumber'],
  law: {
    statement: 'For every sequence of downloads, Tarik kembali and Pengaturan saves, an entry\'s first download gives it the count, and the count goes up by one; every later download gives the same number and text, whatever the text would be now.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => differs('downloads', GIVEN, of(plan, 'download', seenOf(trace)), of(plan, 'download', e), 'another number, text or count after a download') ?? pass,
  calibrations: [{
    name: 'a kept text replaced', law: GIVEN, history: { constructed: 'the probe' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => s.map((x, k) => (k === 8 ? { ...x, answer: { number: 5, label: '5/b' } } : x))),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'nomor.neverTwo',
  owns: ['src/modules/settings/service.ts#assignCertificateNumber', 'src/modules/settings/service.ts#takeBackCertificateIn', 'src/modules/settings/service.ts#updateSettingsIn'],
  law: {
    statement: 'For every sequence of downloads, Tarik kembali and Pengaturan saves, after every step no two entries hold one number, and the count is above every number held.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  // A relation on what production holds, not the model's numbers: it holds whatever the other laws say
  check: (_p, trace): Verdict => {
    const broken = seenOf(trace).flatMap((s, k) => {
      const ns = Object.values(s.state?.held ?? {}).map((v) => Number(v.split(' ')[0]))
      return new Set(ns).size !== ns.length || ns.some((n) => n >= s.state.count) ? [{ step: k, state: s.state }] : []
    })
    return differs('numbers held', NEVER_TWO, broken, [], 'two entries with one number, or a count not above a number held') ?? pass
  },
  calibrations: [{
    name: 'a count at a number held', law: NEVER_TWO, history: { constructed: 'the probe' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => s.map((x, k) => (k === 1 ? { ...x, state: { ...x.state, count: 6 } } : x))),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'nomor.takeBack',
  owns: ['src/modules/settings/service.ts#takeBackCertificateIn'],
  law: {
    statement: 'For every Tarik kembali, it takes back only the highest number held and only when it is the number the page showed: that entry loses its number and text and the count steps back to it; otherwise nothing changes (TIDAK_ADA_NOMOR with none held, NOMOR_TERAKHIR_BERUBAH when the page\'s number is not the highest).',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => differs('Tarik kembali', TAKE_BACK, of(plan, 'takeBack', seenOf(trace)), of(plan, 'takeBack', e), 'another number taken back, another count, or another refusal') ?? pass,
  calibrations: [{
    name: 'a number below the highest taken back', law: TAKE_BACK, history: { constructed: 'the probe' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => s.map((x, k) => (k === 2 ? { answer: { next: 5, last: 6 }, state: { count: 5, held: { E1: '6 6/a' } } } : x))),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'nomor.count',
  owns: ['src/modules/settings/service.ts#updateSettingsIn'],
  law: {
    statement: 'For every Pengaturan save, a count at or below a number in use is refused with NOMOR_SERTIFIKAT_TERPAKAI and changes nothing; any other is saved.',
    authority: AUTHORITY, limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (plan, trace, e): Verdict => differs('Pengaturan', COUNT, of(plan, 'setCount', seenOf(trace)), of(plan, 'setCount', e), 'a count saved that was refused, or refused that was saved') ?? pass,
  calibrations: [{
    name: 'a count at the highest saved', law: COUNT, history: { constructed: 'empty and at the highest' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => s.map((x, k) => (k === 2 ? { answer: { next: 1, last: 1 }, state: { count: 1, held: x.state.held } } : x))),
  }],
})
