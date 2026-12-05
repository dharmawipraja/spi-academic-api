import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { examAverageSql, examDoneSql, examNilaiOf, studentNilaiOf } from '../src/modules/magang/grades.ts'
import { makeCohort, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'

let n = 0
async function setup() {
  const supervisor = await makeDosen()
  const dosen = [await makeDosen(), await makeDosen()]
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const s = await makeStudent({ nim: `26FBR${String(9000 + n++)}`, cohortId: kelas.id, status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: supervisor.id })
  const [m] = [...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[]
  return { magangId: m.id, supervisor, dosen, profileId: s.profileId }
}
type P = [number | null, number | null, number | null, number | null, number | null]
async function grade(magangId: string, role: string, dosenId: string | null, p: P) {
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_kehadiran, score_tugas, score_sikap, score_praktik, score_ujian)
    values ('ujian_laporan', ${magangId}, ${role}, ${dosenId}, ${p[0]}, ${p[1]}, ${p[2]}, ${p[3]}, ${p[4]})`)
}
const three = async (s: Awaited<ReturnType<typeof setup>>, a: P, b: P, c: P) => {
  await grade(s.magangId, 'pembimbing', null, a); await grade(s.magangId, 'penguji_1', s.dosen[0].id, b); await grade(s.magangId, 'penguji_2', s.dosen[1].id, c)
}
const T = (magangId: string) => ({ exam: 'ujian_laporan' as const, magangId })

test("a grader's result uses the mata kuliah formula", async () => {
  const s = await setup()
  await grade(s.magangId, 'pembimbing', null, [80, 70, 90, 60, 100])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders[0].result).toBe(78)
  expect(r.graders[0].scores.praktik).toBe(60)
})

test('the average needs all three results', async () => {
  const s = await setup()
  await grade(s.magangId, 'pembimbing', null, [80, 80, 80, 80, 80])
  await grade(s.magangId, 'penguji_1', s.dosen[0].id, [70, 70, 70, 70, 70])
  let r = await examNilaiOf(db, T(s.magangId))
  expect(r).toMatchObject({ average: null, done: 2 })
  await grade(s.magangId, 'penguji_2', s.dosen[1].id, [91, 91, 91, 91, 91])
  r = await examNilaiOf(db, T(s.magangId))
  expect(r).toMatchObject({ average: 80.33, done: 3 })
})

test("one empty part with weight above 0 leaves that grader's result empty", async () => {
  const s = await setup()
  await three(s, [80, 80, 80, 80, null], [80, 80, 80, 80, 80], [80, 80, 80, 80, 80])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders[0].result).toBeNull()
  expect(r).toMatchObject({ average: null, done: 2 })
})

test('a part with weight 0 may stay empty', async () => {
  const s = await setup()
  await ownerDb.execute(sql`update magang set weight_kehadiran = 20, weight_tugas = 10, weight_sikap = 10, weight_praktik = 60, weight_ujian = 0 where id = ${s.magangId}`)
  await three(s, [100, 100, 100, 100, null], [100, 100, 100, 100, null], [100, 100, 100, 100, null])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r).toMatchObject({ average: 100, done: 3 })
})

test('all zeros is a result of 0, not empty', async () => {
  const s = await setup()
  const z: P = [0, 0, 0, 0, 0]
  await three(s, z, z, z)
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders[0].result).toBe(0)
  expect(r).toMatchObject({ average: 0, done: 3 })
})

test('frozen weights win over EXAM_WEIGHTS', async () => {
  const s = await setup()
  await ownerDb.execute(sql`update magang set weight_kehadiran = 100, weight_tugas = 0, weight_sikap = 0, weight_praktik = 0, weight_ujian = 0 where id = ${s.magangId}`)
  await grade(s.magangId, 'pembimbing', null, [50, null, null, null, null])
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.weights.kehadiran).toBe(100)
  expect(r.graders[0].result).toBe(50)
})

test("examNilaiOf names the magang's supervisor as pembimbing, and lists 3 graders with no rows", async () => {
  const s = await setup()
  const r = await examNilaiOf(db, T(s.magangId))
  expect(r.graders.map((g) => g.role)).toEqual(['pembimbing', 'penguji_1', 'penguji_2'])
  expect(r.graders[0].dosen?.id).toBe(s.supervisor.id)
  expect(r.graders[1].dosen).toBeNull()
  expect(r).toMatchObject({ average: null, done: 0, weights: { kehadiran: 20, ujian: 25 } })
  expect(r.graders.every((g) => g.result === null && g.scores.ujian === null)).toBe(true)
  const nil = await studentNilaiOf(db, s.profileId)
  expect(nil.ujianLaporan?.done).toBe(0)
  expect(nil.tugasAkhir).toBeNull()
})

test('examAverageSql equals examNilaiOf().average', async () => {
  const s = await setup()
  await three(s, [80, 70, 90, 60, 100], [81, 71, 91, 61, 99], [79, 70, 88, 65, 97])
  const r = await examNilaiOf(db, T(s.magangId))
  const [row] = [...(await db.execute(sql`select ${examAverageSql('ujian_laporan', sql`${s.magangId}::uuid`)} as a, ${examDoneSql('ujian_laporan', sql`${s.magangId}::uuid`)} as d`))] as { a: string; d: number }[]
  expect(Number(row.a)).toBe(r.average)
  expect(row.d).toBe(3)
})
