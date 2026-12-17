import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { examAverageSql, examDoneSql, examNilaiOf, examNilaisOf, studentNilaiOf } from '../src/modules/magang/grades.ts'
import { makeCohort, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

let n = 0
async function setup(label = 'A') {
  const supervisor = await makeDosen()
  const dosen = [await makeDosen(), await makeDosen()]
  const kelas = await makeCohort({ intakeYear: 2026, label })
  const s = await makeStudent({ nim: `26FBR${String(9000 + n++)}`, cohortId: kelas.id, status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: supervisor.id })
  const m = firstRow([...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[])
  return { magangId: m.id, supervisor, dosen, profileId: s.profileId }
}
// Scores in the order of the role's aspects: the pembimbing's three, a penguji's five
type P = (number | null)[]
const COLS = { pembimbing: ['format', 'bimbingan', 'ketepatan'], penguji: ['pendahuluan', 'teori', 'pembahasan', 'presentasi', 'materi'] }
async function grade(magangId: string, role: string, dosenId: string | null, p: P) {
  const cols = role === 'pembimbing' ? COLS.pembimbing : COLS.penguji
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, ${sql.raw(cols.map((c) => `score_${c}`).join(', '))})
    values ('ujian_laporan', ${magangId}, ${role}, ${dosenId}, ${sql.join(p.map((v) => sql`${v}`), sql`, `)})`)
}
const three = async (s: Awaited<ReturnType<typeof setup>>, a: P, b: P, c: P) => {
  await grade(s.magangId, 'pembimbing', null, a); await grade(s.magangId, 'penguji_1', defined(s.dosen[0]).id, b); await grade(s.magangId, 'penguji_2', defined(s.dosen[1]).id, c)
}
const T = (magangId: string) => ({ exam: 'ujian_laporan' as const, magangId })

test("a grader's result weighs their role's aspects, and their scores hold only those", async () => {
  const s = await setup()
  await grade(s.magangId, 'pembimbing', null, [90, 80, 70])
  await grade(s.magangId, 'penguji_1', defined(s.dosen[0]).id, [80, 85, 90, 75, 70])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders[0]).toMatchObject({ result: 81, scores: { format: 90, bimbingan: 80, ketepatan: 70 } })
  expect(Object.keys(defined(r.graders[0]).scores)).toEqual(['format', 'bimbingan', 'ketepatan'])
  expect(r.graders[1]).toMatchObject({ result: 80, scores: { pendahuluan: 80, teori: 85, pembahasan: 90, presentasi: 75, materi: 70 } })
  expect(Object.keys(defined(r.graders[2]).scores)).toEqual(['pendahuluan', 'teori', 'pembahasan', 'presentasi', 'materi'])
})

test('the average needs all three results', async () => {
  const s = await setup()
  await grade(s.magangId, 'pembimbing', null, [80, 80, 80])
  await grade(s.magangId, 'penguji_1', defined(s.dosen[0]).id, [70, 70, 70, 70, 70])
  let r = await examNilaiOf(db, T(s.magangId))
  expect(r).toMatchObject({ average: null, done: 2 })
  await grade(s.magangId, 'penguji_2', defined(s.dosen[1]).id, [91, 91, 91, 91, 91])
  r = await examNilaiOf(db, T(s.magangId))
  expect(r).toMatchObject({ average: 80.33, done: 3 })
})

test("one empty aspect leaves that grader's result empty", async () => {
  const s = await setup()
  await three(s, [80, 80, null], [80, 80, 80, 80, 80], [80, 80, 80, 80, null])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders.map((g) => g.result)).toEqual([null, 80, null])
  expect(r).toMatchObject({ average: null, done: 1 })
})

test('all zeros is a result of 0, not empty', async () => {
  const s = await setup()
  await three(s, [0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(defined(r.graders[0]).result).toBe(0)
  expect(r).toMatchObject({ average: 0, done: 3 })
})

test('frozen weights win over EXAM_WEIGHTS, and an aspect weighted 0 still has to be filled', async () => {
  const s = await setup()
  await ownerDb.execute(sql`update magang set weight_format = 100, weight_bimbingan = 0, weight_ketepatan = 0, weight_pendahuluan = 60, weight_teori = 10,
    weight_pembahasan = 10, weight_presentasi = 10, weight_materi = 10 where id = ${s.magangId}`)
  await grade(s.magangId, 'pembimbing', null, [50, null, null])
  let r = await examNilaiOf(db, T(s.magangId))
  expect(r.weights).toEqual({ pembimbing: { format: 100, bimbingan: 0, ketepatan: 0 }, penguji: { pendahuluan: 60, teori: 10, pembahasan: 10, presentasi: 10, materi: 10 } })
  expect(defined(r.graders[0]).result).toBeNull()
  await ownerDb.execute(sql`update exam_grades set score_bimbingan = 10, score_ketepatan = 10 where magang_id = ${s.magangId}`)
  await grade(s.magangId, 'penguji_1', defined(s.dosen[0]).id, [100, 50, 50, 50, 50])
  r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders.map((g) => g.result)).toEqual([50, 80, null])
})

test("examNilaiOf names the magang's supervisor as pembimbing, and lists 3 graders with no rows", async () => {
  const s = await setup()
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders.map((g) => g.role)).toEqual(['pembimbing', 'penguji_1', 'penguji_2'])
  expect(defined(r.graders[0]).dosen?.id).toBe(s.supervisor.id)
  expect(defined(r.graders[1]).dosen).toBeNull()
  expect(r).toMatchObject({ average: null, done: 0, weights: { pembimbing: { format: 40, bimbingan: 30, ketepatan: 30 }, penguji: { pendahuluan: 20, materi: 20 } } })
  expect(r.graders.map((g) => g.scores)).toEqual([
    { format: null, bimbingan: null, ketepatan: null },
    { pendahuluan: null, teori: null, pembahasan: null, presentasi: null, materi: null },
    { pendahuluan: null, teori: null, pembahasan: null, presentasi: null, materi: null },
  ])
  expect(r.graders.every((g) => g.result === null)).toBe(true)
  const nil = await studentNilaiOf(db, s.profileId)
  expect(nil.ujianLaporan?.done).toBe(0)
  expect(nil.tugasAkhir).toBeNull()
})

test('examAverageSql equals examNilaiOf().average', async () => {
  const s = await setup()
  await three(s, [80, 70, 90], [81, 71, 91, 61, 99], [79, 70, 88, 65, 97])
  const r = await examNilaiOf(db, T(s.magangId))
  const row = firstRow([...(await db.execute(sql`select ${examAverageSql('ujian_laporan', sql`${s.magangId}::uuid`)} as a, ${examDoneSql('ujian_laporan', sql`${s.magangId}::uuid`)} as d`))] as { a: string; d: number }[])
  expect(Number(row.a)).toBe(r.average)
  expect(r.average).toBe(80.13)
  expect(row.d).toBe(3)
})

// The dosen's Nilai list reads a page of exams at once: each must come out as examNilaiOf gives it alone, whatever its weights
test('examNilaisOf gives each exam what examNilaiOf gives it alone', async () => {
  const [a, b, c] = [await setup('A'), await setup('B'), await setup('C')]
  await three(a, [80, 70, 90], [81, 71, 91, 61, 99], [79, 70, 88, 65, 97])
  await ownerDb.execute(sql`update magang set weight_format = 100, weight_bimbingan = 0, weight_ketepatan = 0, weight_pendahuluan = 60, weight_teori = 10,
    weight_pembahasan = 10, weight_presentasi = 10, weight_materi = 10 where id = ${b.magangId}`)
  await three(b, [50, 10, 10], [100, 50, 50, 50, 50], [90, 80, 70, 60, 50])
  await grade(c.magangId, 'penguji_2', defined(c.dosen[1]).id, [10, 20, 30, 40, null])
  const none = '00000000-0000-4000-8000-000000000000'
  const ids = [b.magangId, none, a.magangId, c.magangId]
  const many = await examNilaisOf(db, 'ujian_laporan', ids)
  expect([...many.keys()]).toEqual(ids)
  for (const id of ids) expect(many.get(id)).toEqual(await examNilaiOf(db, T(id)))
  // Not each other's: b keeps its own weights and results, a the default ones
  expect(many.get(b.magangId)?.weights.pembimbing).toEqual({ format: 100, bimbingan: 0, ketepatan: 0 })
  expect(many.get(a.magangId)?.average).toBe(80.13)
  expect(many.get(none)).toMatchObject({ average: null, done: 0 })
  expect(many.get(none)?.graders.every((g) => g.dosen === null && g.result === null)).toBe(true)
  expect(await examNilaisOf(db, 'ujian_laporan', [])).toEqual(new Map())
})
