/*
This oracle owns which waiting students a gelombang takes in: when it opens (Buka gelombang, `createRoundIn`) and when
its Pendaftaran tutup moves (`updateRoundIn`), with the count and the NIMs it reports. It owns those two in
src/modules/graduation/rounds.ts and the waiting students' read they share (`takeWaiting`).

```ts
await createRoundIn(tx, { registrationClosesOn: '2026-03-02', … }, actor) // → { id, joined }: each waiting Lulus whose final document came in by 2026-03-02
await updateRoundIn(tx, id, { registrationClosesOn: '2026-07-01' }, actor) // → { joined }: the waiting ones the later day reaches; nobody leaves
// → the answer's joined and the audit row's joinedNims name exactly the students taken in
```

Why does a D3 whose laporan came in on 1 March still wait when a gelombang opens until 2 March? Its final document is the
tugas akhir, which came in on 1 July. A D3 made Lulus before the tugas akhir rule has none, and goes by its laporan.

Three parts decide it. Waiting: a Lulus student with a wisuda record, not Batal wisuda, never Hadir, and in no open
gelombang; Tidak hadir and Tidak ikut in a closed one wait again. The final day: the laporan's, a D3's tugas akhir's
(its laporan's when it has none). The Pendaftaran tutup: the gelombang's day, which may have passed already.

The laws:
1. For every gelombang opened, the students who join at that moment are exactly the waiting ones whose final day is on or
   before its Pendaftaran tutup, even when that day has passed (spec 2026-11-18 §6.3, G-17: "pulls in the same students
   an upload would"; graduation/join.ts joinableRound).
2. For every change of an open gelombang's Pendaftaran tutup, the waiting students whose final day is on or before the
   new day join, and nobody already in it leaves, also when the new day is earlier (spec §6.3: "Moving Pendaftaran tutup
   later pulls in waiting students whose laporan came in by the new date"; the earlier move by decision). A move to the
   same day changes nothing and writes no audit row.
3. For every opening and every change of the day, `joined` and the audit row's NIMs name exactly the students who joined.
4. For every Buka gelombang while a gelombang is open, it is refused with ROUND_STILL_OPEN, and nothing changes: no new
   gelombang, nobody joins, no audit row (spec §6.3: one gelombang open at a time; rounds.ts stillOpen).
5. For every change of a closed gelombang's Pendaftaran tutup to another day, it is refused with ROUND_CLOSED, and nothing
   changes: its day, its students, no audit row. Its own day again is no change (rounds.ts updateRoundIn: "A closed round
   keeps its students and its Pendaftaran tutup").

How the oracle knows. Each history is up to five students of one jurusan, D2 or D3, Lulus or In house, each with a
laporan day, a D3's tugas akhir day or none, and what happened to them in one closed gelombang (nothing, Tidak hadir,
Tidak ikut, Hadir) or Batal wisuda; then a gelombang opens until a day, and up to three moves follow. The days come from
one short list around the final days, so a final day often falls on a Pendaftaran tutup. The driver writes the
students in a transaction after clearing the wisuda tables there (the suite may leave a gelombang behind), opens and
moves through the production calls, reads after each step who is in the open gelombang, what the call answered and the
audit row, and rolls back. Then it may open a second gelombang, and may move the closed one's day (to one of the list,
or its own); for those it reads the answer and whether the gelombangs, who is in each, or the audit rows changed.
The model reads the plan alone.

Limits. One jurusan, one closed gelombang, no ceremony; the gelombang's other fields are not changed (a closed
gelombang's name and ceremony stay correctable, and its payment instructions refused, as the suite tests). A Lulus with no
final document (stopped with LAPORAN_TIDAK_ADA) is outside: every Lulus here has its laporan.
*/
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { auditLogs } from '../audit/schema.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { magang, tugasAkhir } from '../magang/schema.ts'
import { insertMagang } from '../magang/service.ts'
import { partners } from '../partners/schema.ts'
import { firstPeriod } from '../students/periods.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { createRoundIn, lockRounds, updateRoundIn } from './rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { defined } from '../../lib/test-support.ts'

// ---- Histories --------------------------------------------------------------------------------------------------

// The days a final document comes in on and a Pendaftaran tutup falls on: one list, so they meet often
const DAYS = ['2026-02-01', '2026-03-01', '2026-03-02', '2026-03-03', '2026-06-30', '2026-07-01'] as const
// What happened before: nothing, an entry in the closed gelombang that ended so, or Batal wisuda
const PASTS = ['none', 'tidak_hadir', 'tidak_ikut', 'hadir', 'batal'] as const
type Past = (typeof PASTS)[number]

const day = fc.integer({ min: 0, max: DAYS.length - 1 })
const often = <T>(value: T, rest: fc.Arbitrary<T>, weight = 3) => fc.oneof({ weight, arbitrary: fc.constant(value) }, { weight: 1, arbitrary: rest })
const student = fc.record({
  d3: fc.boolean(), lulus: often(true, fc.constant(false), 5), laporan: day,
  // A D3's tugas akhir day: index 0 none (made Lulus before the tugas akhir rule), else DAYS[i - 1]
  ta: fc.integer({ min: 0, max: DAYS.length }),
  past: often(0, fc.integer({ min: 1, max: PASTS.length - 1 })),
})
const history = fc.record({
  students: fc.array(student, { minLength: 1, maxLength: 5 }),
  open: day,
  moves: fc.array(day, { maxLength: 3 }),
  // Then: a second Buka gelombang, and a move of the closed gelombang's day (0 its own day, else DAYS[i - 1])
  again: fc.boolean(),
  closedMove: fc.option(fc.integer({ min: 0, max: DAYS.length }), { nil: null }),
})
type StudentH = { d3: boolean; lulus: boolean; laporan: number; ta: number; past: number }
type History = { students: StudentH[]; open: number; moves: number[]; again: boolean; closedMove: number | null }

// ---- Plan -----------------------------------------------------------------------------------------------------------

type Student = { d3: boolean; lulus: boolean; laporanOn: string; taOn: string | null; past: Past }
type Plan = { students: Student[]; open: string; moves: string[]; again: boolean; closedMove: string | null }
// The closed gelombang's Pendaftaran tutup
const CLOSED_ON = '2025-12-31'

function resolve(h: History): Plan {
  const day = (i: number) => defined(DAYS[i], 'day')
  return {
    // Only a Lulus has a wisuda record, so only a Lulus has a past in wisuda; only a D3 has a tugas akhir
    students: h.students.map((s) => ({ d3: s.d3, lulus: s.lulus, laporanOn: day(s.laporan), taOn: s.d3 && s.ta ? day(s.ta - 1) : null, past: s.lulus ? defined(PASTS[s.past], 'past') : 'none' })),
    open: day(h.open), moves: h.moves.map(day),
    again: h.again, closedMove: h.closedMove === null ? null : h.closedMove === 0 ? CLOSED_ON : day(h.closedMove - 1),
  }
}

// ---- Model --------------------------------------------------------------------------------------------------------

const label = (i: number) => `S${i}`
/** The final day: a D3's tugas akhir's, or its laporan's when it has none; anyone else's laporan */
const finalOn = (s: Student) => (s.d3 && s.taOn !== null ? s.taOn : s.laporanOn)
/** Waiting for a gelombang before this one opens: Lulus, not Batal, never Hadir */
const waits = (s: Student) => s.lulus && s.past !== 'hadir' && s.past !== 'batal'

// One step's observation: who is in the open gelombang after it, what the call said joined, the audit row's count and NIMs
type Step = { inside: string[]; joined: number; audit: { joined: number; nims: string[] } | null }
// A step that must change nothing: what it answered (an error code, or how many joined) and what changed after it
type Refusal = { do: 'open again' | 'move the closed'; answer: string; changed: string[] }
type Expected = { steps: Step[]; refusals: Refusal[] }

function expected(plan: Plan): Expected {
  const inside = new Set<string>()
  // Laws 1 and 2: each step takes in the waiting students not yet inside whose final day is on or before the day
  const take = (on: string) => {
    const now = plan.students.flatMap((s, i) => (waits(s) && !inside.has(label(i)) && finalOn(s) <= on ? [label(i)] : []))
    for (const w of now) inside.add(w)
    return now
  }
  const step = (joined: string[] | null): Step => ({
    inside: [...inside].sort(), joined: joined?.length ?? 0,
    // Law 3: the count and the NIMs name the students taken in; a move to the same day writes no row
    audit: joined === null ? null : { joined: joined.length, nims: [...joined].sort() },
  })
  const steps = [step(take(plan.open))]
  let current = plan.open
  for (const on of plan.moves) {
    steps.push(step(on === current ? null : take(on)))
    current = on
  }
  // Laws 4 and 5: refused, or the closed gelombang's own day, which is no change; either way nothing changes
  const refusals: Refusal[] = []
  if (plan.again) refusals.push({ do: 'open again', answer: 'ROUND_STILL_OPEN', changed: [] })
  if (plan.closedMove !== null) refusals.push({ do: 'move the closed', answer: plan.closedMove === CLOSED_ON ? 'joined 0' : 'ROUND_CLOSED', changed: [] })
  return { steps, refusals }
}

// ---- States ---------------------------------------------------------------------------------------------------------

const STATES = [
  'joins on its Pendaftaran tutup', 'joins before its Pendaftaran tutup', 'waits: the final day after', 'a D3 waits though its laporan is on time',
  'a D3 with no tugas akhir joins by its laporan', 'Tidak hadir before joins', 'Tidak ikut before joins', 'Hadir never joins', 'Batal never joins',
  'not Lulus never joins', 'nobody joins on opening', 'several join at once', 'a later day takes in', 'an earlier day keeps everyone',
  'a move to the same day', 'opening while one is open', 'the closed gelombang moved to another day', 'the closed gelombang given its own day',
  'the closed gelombang moved while someone waits',
] as const

function states(plan: Plan): string[] {
  const out = new Set<string>()
  const { steps: e } = expected(plan)
  const opened = defined(e[0]).audit!.nims
  if (!opened.length) out.add('nobody joins on opening')
  if (opened.length > 1) out.add('several join at once')
  for (const [i, s] of plan.students.entries()) {
    const joins = opened.includes(label(i))
    if (joins) out.add(finalOn(s) === plan.open ? 'joins on its Pendaftaran tutup' : 'joins before its Pendaftaran tutup')
    if (waits(s) && !joins) out.add('waits: the final day after')
    if (waits(s) && !joins && s.d3 && s.taOn !== null && s.laporanOn <= plan.open) out.add('a D3 waits though its laporan is on time')
    if (joins && s.d3 && s.taOn === null) out.add('a D3 with no tugas akhir joins by its laporan')
    if (joins && s.past === 'tidak_hadir') out.add('Tidak hadir before joins')
    if (joins && s.past === 'tidak_ikut') out.add('Tidak ikut before joins')
    if (s.past === 'hadir' && finalOn(s) <= plan.open) out.add('Hadir never joins')
    if (s.past === 'batal' && finalOn(s) <= plan.open) out.add('Batal never joins')
    if (!s.lulus && finalOn(s) <= plan.open) out.add('not Lulus never joins')
  }
  let current = plan.open
  for (const [k, on] of plan.moves.entries()) {
    const step = defined(e[k + 1])
    if (on === current) out.add('a move to the same day')
    else if (step.joined) out.add('a later day takes in')
    else if (on < current && defined(e[k]).inside.length) out.add('an earlier day keeps everyone')
    current = on
  }
  if (plan.again) out.add('opening while one is open')
  if (plan.closedMove === CLOSED_ON) out.add('the closed gelombang given its own day')
  else if (plan.closedMove !== null) {
    out.add('the closed gelombang moved to another day')
    // One still waiting whose final day the new day reaches: the move would take them in if it were allowed
    if (plan.students.some((s, i) => waits(s) && !e.at(-1)!.inside.includes(label(i)) && finalOn(s) <= plan.closedMove!)) out.add('the closed gelombang moved while someone waits')
  }
  return [...out]
}

// ---- Constructed histories ----------------------------------------------------------------------------------------

const D = (d: (typeof DAYS)[number]) => DAYS.indexOf(d)
const base: StudentH = { d3: false, lulus: true, laporan: D('2026-03-02'), ta: 0, past: 0 }
const st = (o: Partial<StudentH> = {}): StudentH => ({ ...base, ...o })
const TA = (d: (typeof DAYS)[number]) => D(d) + 1

const constructed: { name: string; enters: string[]; build: () => History }[] = [
  // The probe: open until 2 March, move to 1 July, back to 1 February
  { name: 'open, later, earlier', enters: ['joins on its Pendaftaran tutup', 'joins before its Pendaftaran tutup', 'waits: the final day after', 'a D3 waits though its laporan is on time',
    'a D3 with no tugas akhir joins by its laporan', 'several join at once', 'a later day takes in', 'an earlier day keeps everyone'],
  build: () => ({ students: [st(), st({ laporan: D('2026-03-03') }), st({ d3: true, laporan: D('2026-03-01'), ta: TA('2026-07-01') }), st({ d3: true, laporan: D('2026-03-01') })],
    open: D('2026-03-02'), moves: [D('2026-07-01'), D('2026-02-01')], again: false, closedMove: null }) },
  // After an earlier gelombang: Tidak hadir, Tidak ikut, Hadir; Batal wisuda; not Lulus
  { name: 'after an earlier gelombang', enters: ['Tidak hadir before joins', 'Tidak ikut before joins', 'Hadir never joins', 'Batal never joins', 'not Lulus never joins'],
    build: () => ({ students: [st({ past: 1 }), st({ past: 2 }), st({ past: 3 }), st({ past: 4 }), st({ lulus: false })], open: D('2026-07-01'), moves: [], again: false, closedMove: null }) },
  // Nobody's day reached; a move to the same day
  { name: 'nobody yet', enters: ['nobody joins on opening', 'waits: the final day after', 'a move to the same day'],
    build: () => ({ students: [st({ laporan: D('2026-07-01') })], open: D('2026-02-01'), moves: [D('2026-02-01')], again: false, closedMove: null }) },
  // A Tidak hadir still waiting; a second gelombang opened; the closed one moved to a day that reaches them
  { name: 'open again, move the closed', enters: ['opening while one is open', 'the closed gelombang moved to another day', 'the closed gelombang moved while someone waits'],
    build: () => ({ students: [st({ past: 1, laporan: D('2026-07-01') }), st()], open: D('2026-03-02'), moves: [], again: true, closedMove: D('2026-07-01') + 1 }) },
  // The closed gelombang given its own day again
  { name: 'the closed keeps its day', enters: ['the closed gelombang given its own day'],
    build: () => ({ students: [st({ past: 1, laporan: D('2026-07-01') })], open: D('2026-02-01'), moves: [], again: false, closedMove: 0 }) },
]

// ---- Driver ---------------------------------------------------------------------------------------------------------

const ROLLBACK = Symbol('rollback')
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')

async function write(tx: DbOrTx, plan: Plan, key: string) {
  // The rounds lock first, as every wisuda write takes it; then the wisuda tables are this history's alone
  await lockRounds(tx)
  await tx.delete(wisudaEntries)
  await tx.delete(wisudaRecords)
  await tx.delete(graduationRounds)
  const { id: closedId } = firstRow(await tx.insert(graduationRounds).values({ name: `Gelombang ${key} lalu`, registrationClosesOn: '2025-12-31', paymentInstructions: 'Oracle', closedAt: new Date() }).returning({ id: graduationRounds.id }))
  const { id: jurusanId } = firstRow(await tx.insert(jurusan).values({ code: key, name: `Oracle ${key}` }).returning({ id: jurusan.id }))
  const user = async (name: string) => defined((await tx.insert(users).values({ name, email: `${randomUUID()}@oracle.test`, passwordHash: 'x', phone: '081234567890' }).returning({ id: users.id }))[0]).id
  const actor = await user(`${key} Staf`)
  const dosen = await user(`${key} Dosen`)
  const { id: partnerId } = firstRow(await tx.insert(partners).values({ name: `Hotel ${key}`, type: 'hotel', startDate: '2025-01-01', endDate: '2027-12-31' }).returning({ id: partners.id }))
  const nims: Record<string, string> = {}
  for (const [i, s] of plan.students.entries()) {
    const nim = `G${key}${i}`
    nims[nim] = label(i)
    const { id: studentId } = firstRow(await tx.insert(students).values({ userId: await user(`${key} Mahasiswa ${i}`), nim, gender: 'l', totalFee: 1_000_000, paidAmount: 1_000_000 }).returning({ id: students.id }))
    const { id } = firstRow(await tx.insert(studentProfiles).values({ studentId, jurusanId, level: s.d3 ? 'd3' : 'd2', intakeYear: 2024, intakeWave: 'reguler', angkatan: 24 }).returning({ id: studentProfiles.id }))
    const magangId = await insertMagang(tx, { profileId: id, supervisorId: dosen, partnerId, startedOn: '2025-09-01', endedOn: s.laporanOn, endedAs: 'kembali' })
    await tx.update(magang).set({ laporanDriveId: `d-${key}-${i}`, laporanName: 'laporan.pdf', laporanReceivedOn: s.laporanOn, laporanReceivedAt: new Date(`${s.laporanOn}T10:00:00+08:00`) }).where(eq(magang.id, magangId))
    if (s.taOn) await tx.insert(tugasAkhir).values({ studentProfileId: id, driveId: `t-${key}-${i}`, name: 'tugas-akhir.pdf', receivedOn: s.taOn, receivedAt: new Date(`${s.taOn}T10:00:00+08:00`) })
    await firstPeriod(tx, id, studentId, { status: s.lulus ? 'lulus' : 'in_house', startedOn: '2026-08-01', reason: null, magangId: null })
    if (!s.lulus) continue
    const now = new Date()
    await tx.insert(wisudaRecords).values({ studentProfileId: id, lulusVia: 'luluskan', feePaidAt: s.past === 'hadir' ? now : null, ...(s.past === 'batal' && { batalReason: 'Oracle', batalAt: now }) })
    if (s.past === 'tidak_hadir' || s.past === 'tidak_ikut' || s.past === 'hadir') {
      await tx.insert(wisudaEntries).values({ roundId: closedId, studentProfileId: id, joinedAt: now, outcome: s.past, tidakIkutReason: s.past === 'tidak_ikut' ? 'Oracle' : null })
    }
  }
  return { actor, nims, closedId }
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const key = letters(5)
  try {
    await db.transaction(async (tx) => {
      const { actor, nims, closedId } = await write(tx, plan, key)
      const who = (nim: unknown) => nims[String(nim)] ?? `stray ${String(nim)}`
      // Who is in the open gelombang, and the audit rows the step wrote (read after the step, newest last: by id, since
      // createdAt is the transaction's start for every row)
      const look = async (roundId: string, audits: number) => {
        const inside = (await tx.select({ nim: students.nim }).from(wisudaEntries).innerJoin(graduationRounds, and(eq(graduationRounds.id, wisudaEntries.roundId), isNull(graduationRounds.closedAt)))
          .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaEntries.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId))).map((r) => who(r.nim)).sort()
        const rows = await tx.select({ after: auditLogs.after }).from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'graduation_round'), eq(auditLogs.entityId, roundId), sql`${auditLogs.action} in ('graduation.round_created', 'graduation.round_updated')`)).orderBy(auditLogs.id)
        const fresh = rows.slice(audits).map((r) => {
          const after = r.after as { joined?: unknown; joinedNims?: unknown } | null
          return { joined: after?.joined, nims: (Array.isArray(after?.joinedNims) ? after.joinedNims : []).map(who).sort() }
        })
        return { inside, fresh, count: rows.length }
      }
      // Each step on a savepoint, so a refusal is observed and the rest of the history still runs
      const run = async <T>(f: (s: DbOrTx) => Promise<T>) => {
        try {
          return { ok: await tx.transaction(f) }
        } catch (error) {
          return { error: error instanceof AppError ? error.code : String(error) }
        }
      }
      const opened = await run((s) => createRoundIn(s, { name: `Gelombang ${key}`, registrationClosesOn: plan.open, paymentInstructions: 'Oracle' }, { id: actor, ip: null }))
      // A refusal, or an answer that names no gelombang, is what this history observes: the rest can't run without one
      const roundId = 'ok' in opened && typeof opened.ok?.id === 'string' ? opened.ok.id : null
      if (roundId === null) {
        observe('steps', [{ error: 'error' in opened ? opened.error : `no gelombang in the answer: ${JSON.stringify(opened.ok)}` }])
        throw ROLLBACK
      }
      let seen = await look(roundId, 0)
      const answered = 'ok' in opened && Array.isArray(opened.ok?.joined) ? opened.ok.joined.length : null
      const seenSteps: unknown[] = [{ inside: seen.inside, joined: answered, audit: seen.fresh.length === 1 ? seen.fresh[0] : seen.fresh }]
      for (const on of plan.moves) {
        const moved = await run((s) => updateRoundIn(s, roundId, { registrationClosesOn: on }, { id: actor, ip: null }))
        const before = seen.count
        seen = await look(roundId, before)
        seenSteps.push('error' in moved ? { error: moved.error } : { inside: seen.inside, joined: moved.ok?.joined ?? null, audit: seen.fresh.length === 0 ? null : seen.fresh.length === 1 ? seen.fresh[0] : seen.fresh })
      }
      observe('steps', seenSteps)
      // The gelombangs (which, its day, open or closed), who is in each, and how many audit rows the gelombangs have
      const name = (id: string) => (id === closedId ? 'lalu' : id === roundId ? 'baru' : 'another')
      const snapshot = async () => ({
        gelombang: (await tx.select({ id: graduationRounds.id, on: graduationRounds.registrationClosesOn, closedAt: graduationRounds.closedAt }).from(graduationRounds))
          .map((r) => `${name(r.id)} ${r.on} ${r.closedAt ? 'closed' : 'open'}`).sort(),
        students: (await tx.select({ round: wisudaEntries.roundId, nim: students.nim }).from(wisudaEntries)
          .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaEntries.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)))
          .map((r) => `${name(r.round)} ${who(r.nim)}`).sort(),
        audit: defined((await tx.select({ n: sql<number>`count(*)::int` }).from(auditLogs).where(eq(auditLogs.entityType, 'graduation_round')))[0]).n,
      })
      const refusals: Refusal[] = []
      const nothingElse = async (what: Refusal['do'], f: (s: DbOrTx) => Promise<{ joined: number | string[] }>) => {
        const before = await snapshot()
        const r = await run(f)
        const after = await snapshot()
        const answer = 'error' in r ? String(r.error) : `joined ${Array.isArray(r.ok?.joined) ? r.ok.joined.length : r.ok?.joined}`
        refusals.push({ do: what, answer, changed: (['gelombang', 'students', 'audit'] as const).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])) })
      }
      if (plan.again) await nothingElse('open again', (s) => createRoundIn(s, { name: `Gelombang ${key} lagi`, registrationClosesOn: plan.open, paymentInstructions: 'Oracle' }, { id: actor, ip: null }))
      if (plan.closedMove !== null) await nothingElse('move the closed', (s) => updateRoundIn(s, closedId, { registrationClosesOn: plan.closedMove! }, { id: actor, ip: null }))
      observe('refusals', refusals)
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
}

// ---- Laws ---------------------------------------------------------------------------------------------------------

const value = (trace: ReadonlyArray<Observation>, checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value
const replace = (trace: ReadonlyArray<Observation>, checkpoint: string, f: (v: never) => unknown) => trace.map((o) => (o.checkpoint === checkpoint ? { ...o, value: f(o.value as never) } : o))
type Seen = Partial<Step> & { error?: string }
const steps = (trace: ReadonlyArray<Observation>) => (value(trace, 'steps') ?? []) as Seen[]

const histories = { arbitrary: history, states: [...STATES], runs: 50, fixedSeeds: [1], bases: 1, constructed }
const DECIDED = 'Decision by dharmawipraja (GitHub dharmawipraja), 2026-12-12'
const LIMITS = 'Up to five students of one jurusan, one closed gelombang, no ceremony, only the Pendaftaran tutup changed; days from one short list; every Lulus has its laporan (a Lulus with no final document is outside).'
const OPENING = 'opening'
const MOVING = 'moving Pendaftaran tutup'
const REPORTED = 'what it reports'
const STILL_OPEN = 'one open at a time'
const CLOSED = 'a closed gelombang keeps its day'
const refusalsOf = (trace: ReadonlyArray<Observation>, what: Refusal['do']) => ((value(trace, 'refusals') ?? []) as Refusal[]).filter((r) => r.do === what)

oracleProperty<History, Expected, Plan>({
  id: 'gelombang.opening',
  owns: ['src/modules/graduation/rounds.ts#createRoundIn', 'src/modules/graduation/rounds.ts#updateRoundIn'],
  law: {
    statement: 'For every gelombang opened, the students who join at that moment are exactly the waiting Lulus students (not Batal, never Hadir; Tidak hadir and Tidak ikut in an earlier gelombang wait again) whose final document\'s day (the laporan\'s, a D3\'s tugas akhir\'s, its laporan\'s when it has none) is on or before its Pendaftaran tutup, even when that day has passed.',
    authority: `${DECIDED} (law 1 as proposed); spec 2026-11-18 §6.3 and G-17 ("pulls in the same students an upload would"); graduation/join.ts joinableRound (the owner, 2026-11-18; SPI 2026-12-01).`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('opened', OPENING, steps(trace)[0]?.error ?? steps(trace)[0]?.inside, defined(e.steps[0]).inside, 'other students in the gelombang it opened') ?? pass,
  calibrations: [{
    name: 'a D3 joins by its laporan day', law: OPENING, history: { constructed: 'open, later, earlier' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => [{ ...s[0], inside: ['S0', 'S2', 'S3'] }, ...s.slice(1)]),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'gelombang.moving',
  owns: ['src/modules/graduation/rounds.ts#createRoundIn', 'src/modules/graduation/rounds.ts#updateRoundIn'],
  law: {
    statement: 'For every change of an open gelombang\'s Pendaftaran tutup, the waiting students whose final day is on or before the new day join, and nobody already in it leaves, also when the new day is earlier; a move to the same day changes nothing.',
    authority: `${DECIDED}: law 2 as proposed, and an earlier day keeps everyone already in (option a); spec 2026-11-18 §6.3 ("Moving Pendaftaran tutup later pulls in waiting students whose laporan came in by the new date").`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('moved', MOVING, steps(trace).slice(1).map((s) => s.error ?? s.inside), e.steps.slice(1).map((s) => s.inside), 'other students in the gelombang after a move') ?? pass,
  calibrations: [{
    name: 'an earlier day sends one back to waiting', law: MOVING, history: { constructed: 'open, later, earlier' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => [s[0], s[1], { ...s[2], inside: ['S0', 'S3'] }]),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'gelombang.reported',
  owns: ['src/modules/graduation/rounds.ts#createRoundIn', 'src/modules/graduation/rounds.ts#updateRoundIn'],
  law: {
    statement: 'For every opening and every change of the Pendaftaran tutup, the answer\'s joined and the audit row\'s count and NIMs name exactly the students who joined; a move to the same day writes no audit row.',
    authority: `${DECIDED} (law 3 as proposed); rounds.ts RoundUpdated ("How many waiting students a later Pendaftaran tutup took in, so staff are told who changed round"), takeWaiting ("The NIMs taken in, for the audit row").`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('reported', REPORTED, steps(trace).map((s) => s.error ?? { joined: s.joined, audit: s.audit }), e.steps.map((s) => ({ joined: s.joined, audit: s.audit })), 'another count or other NIMs reported') ?? pass,
  calibrations: [{
    name: 'the count misses one', law: REPORTED, history: { constructed: 'open, later, earlier' },
    corrupt: (trace) => replace(trace, 'steps', (s: Seen[]) => [{ ...s[0], joined: 1 }, ...s.slice(1)]),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'gelombang.stillOpen',
  owns: ['src/modules/graduation/rounds.ts#createRoundIn'],
  law: {
    statement: 'For every Buka gelombang while a gelombang is open, it is refused with ROUND_STILL_OPEN, and nothing changes: no new gelombang, nobody joins, no audit row.',
    authority: `${DECIDED} (law 4 as proposed); spec 2026-11-18 §6.3 (one gelombang open at a time); rounds.ts stillOpen; test/graduation-rounds.test.ts.`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('opened again', STILL_OPEN, refusalsOf(trace, 'open again'), e.refusals.filter((r) => r.do === 'open again'), 'a second gelombang opened, or something changed') ?? pass,
  calibrations: [{
    name: 'a second gelombang opened', law: STILL_OPEN, history: { constructed: 'open again, move the closed' },
    corrupt: (trace) => replace(trace, 'refusals', (r: Refusal[]) => r.map((x) => (x.do === 'open again' ? { ...x, answer: 'joined 0', changed: ['gelombang', 'audit'] } : x))),
  }],
})

oracleProperty<History, Expected, Plan>({
  id: 'gelombang.closed',
  owns: ['src/modules/graduation/rounds.ts#updateRoundIn'],
  law: {
    statement: 'For every change of a closed gelombang\'s Pendaftaran tutup to another day, it is refused with ROUND_CLOSED, and nothing changes: its day, its students, no audit row; its own day again is no change.',
    authority: `${DECIDED} (law 5 as proposed); rounds.ts updateRoundIn ("A closed round keeps its students and its Pendaftaran tutup"); test/graduation-rounds.test.ts.`,
    limits: LIMITS,
  },
  histories, resolve, model: expected, reached: states, driver,
  check: (_p, trace, e): Verdict => differs('closed moved', CLOSED, refusalsOf(trace, 'move the closed'), e.refusals.filter((r) => r.do === 'move the closed'), 'a closed gelombang\'s day moved, or someone joined it') ?? pass,
  calibrations: [{
    name: 'the closed gelombang takes one in', law: CLOSED, history: { constructed: 'open again, move the closed' },
    corrupt: (trace) => replace(trace, 'refusals', (r: Refusal[]) => r.map((x) => (x.do === 'move the closed' ? { ...x, answer: 'joined 1', changed: ['gelombang', 'students', 'audit'] } : x))),
  }],
})
