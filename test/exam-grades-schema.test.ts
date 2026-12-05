import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { makeCohort, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'

// exam_grades and the exam weights: the database's own rules (spec 2026-12-05-nilai-tiga-dosen)

async function setup() {
  const supervisor = await makeDosen()
  const dosen = await makeDosen()
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const s = await makeStudent({ nim: '26FBS9001', cohortId: kelas.id, status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: supervisor.id })
  const [m] = [...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[]
  const [ta] = [...(await ownerDb.execute(sql`insert into tugas_akhir (student_profile_id) values (${s.profileId}) returning id`))] as { id: string }[]
  return { magangId: m.id, taId: ta.id, dosenId: dosen.id }
}
const rejects = (p: Promise<unknown>, code: string, constraint?: string) =>
  expect(p).rejects.toMatchObject({ cause: { code, ...(constraint && { constraint_name: constraint }) } })

test('exam_grades_target: the exam names exactly its own target', async () => {
  const { magangId, taId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role) values ('ujian_laporan', ${taId}, 'pembimbing')`), '23514', 'exam_grades_target')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, role) values ('ujian_laporan', 'pembimbing')`), '23514', 'exam_grades_target')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, tugas_akhir_id, role) values ('ujian_laporan', ${magangId}, ${taId}, 'pembimbing')`), '23514', 'exam_grades_target')
})

test('exam_grades_pembimbing_dosen: only the ujian laporan pembimbing has no dosen', async () => {
  const { magangId, taId, dosenId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id) values ('ujian_laporan', ${magangId}, 'pembimbing', ${dosenId})`), '23514', 'exam_grades_pembimbing_dosen')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role) values ('ujian_laporan', ${magangId}, 'penguji_1')`), '23514', 'exam_grades_pembimbing_dosen')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role) values ('tugas_akhir', ${taId}, 'pembimbing')`), '23514', 'exam_grades_pembimbing_dosen')
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role) values ('ujian_laporan', ${magangId}, 'pembimbing')`)
  await ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role, dosen_id) values ('tugas_akhir', ${taId}, 'pembimbing', ${dosenId})`)
})

test('one row per role per exam', async () => {
  const { magangId, taId, dosenId } = await setup()
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id) values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId})`)
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id) values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId})`), '23505')
  await ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role, dosen_id) values ('tugas_akhir', ${taId}, 'penguji_1', ${dosenId})`)
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role, dosen_id) values ('tugas_akhir', ${taId}, 'penguji_1', ${dosenId})`), '23505')
})

test('a part is 0 to 100, and an exam with a grade row can\'t be deleted', async () => {
  const { magangId, dosenId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_ujian) values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId}, 101)`), '23514', 'exam_grades_scores_range')
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role) values ('ujian_laporan', ${magangId}, 'pembimbing')`)
  await rejects(ownerDb.execute(sql`delete from magang where id = ${magangId}`), '23503')
})

test('weights are all null, or all set and summing to 100', async () => {
  const { magangId, taId } = await setup()
  await ownerDb.execute(sql`update magang set weight_kehadiran = null where id = ${magangId}`)
  await rejects(ownerDb.execute(sql`update magang set weight_kehadiran = 100 where id = ${magangId}`), '23514', 'magang_weights')
  await rejects(ownerDb.execute(sql`update magang set weight_kehadiran = 20, weight_tugas = 10, weight_sikap = 10, weight_praktik = 35, weight_ujian = 24 where id = ${magangId}`), '23514', 'magang_weights')
  await rejects(ownerDb.execute(sql`update magang set weight_kehadiran = 120, weight_tugas = -20, weight_sikap = 0, weight_praktik = 0, weight_ujian = 0 where id = ${magangId}`), '23514', 'magang_weights')
  await ownerDb.execute(sql`update magang set weight_kehadiran = 20, weight_tugas = 10, weight_sikap = 10, weight_praktik = 35, weight_ujian = 25 where id = ${magangId}`)
  await rejects(ownerDb.execute(sql`update tugas_akhir set weight_ujian = 25 where id = ${taId}`), '23514', 'tugas_akhir_weights')
  await rejects(ownerDb.execute(sql`update tugas_akhir set weight_kehadiran = 20, weight_tugas = 10, weight_sikap = 10, weight_praktik = 35, weight_ujian = 26 where id = ${taId}`), '23514', 'tugas_akhir_weights')
  await ownerDb.execute(sql`update tugas_akhir set weight_kehadiran = 20, weight_tugas = 10, weight_sikap = 10, weight_praktik = 35, weight_ujian = 25 where id = ${taId}`)
})
