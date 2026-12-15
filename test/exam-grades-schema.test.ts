import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { makeCohort, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// exam_grades and the exam weights: the database's own rules (spec 2026-12-05-nilai-tiga-dosen)

async function setup() {
  const supervisor = await makeDosen()
  const dosen = await makeDosen()
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const s = await makeStudent({ nim: '26FBS9001', cohortId: kelas.id, status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: supervisor.id })
  const m = firstRow([...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${s.profileId}`))] as { id: string }[])
  const ta = firstRow([...(await ownerDb.execute(sql`insert into tugas_akhir (student_profile_id) values (${s.profileId}) returning id`))] as { id: string }[])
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

test('an aspect is 0 to 100, and an exam with a grade row can\'t be deleted', async () => {
  const { magangId, dosenId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_materi) values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId}, 101)`), '23514', 'exam_grades_scores_range')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, score_format) values ('ujian_laporan', ${magangId}, 'pembimbing', -1)`), '23514', 'exam_grades_scores_range')
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role) values ('ujian_laporan', ${magangId}, 'pembimbing')`)
  await rejects(ownerDb.execute(sql`delete from magang where id = ${magangId}`), '23503')
})

test('a pembimbing row cannot hold a penguji aspect', async () => {
  const { magangId, taId, dosenId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, score_pendahuluan) values ('ujian_laporan', ${magangId}, 'pembimbing', '80')`), '23514', 'exam_grades_role_aspects')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, tugas_akhir_id, role, dosen_id, score_materi) values ('tugas_akhir', ${taId}, 'pembimbing', ${dosenId}, '80')`), '23514', 'exam_grades_role_aspects')
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, score_format, score_bimbingan, score_ketepatan) values ('ujian_laporan', ${magangId}, 'pembimbing', 80, 80, 80)`)
})

test('a penguji row cannot hold a pembimbing aspect', async () => {
  const { magangId, dosenId } = await setup()
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_format) values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId}, '80')`), '23514', 'exam_grades_role_aspects')
  await rejects(ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_ketepatan) values ('ujian_laporan', ${magangId}, 'penguji_2', ${dosenId}, '80')`), '23514', 'exam_grades_role_aspects')
  await ownerDb.execute(sql`insert into exam_grades (exam, magang_id, role, dosen_id, score_pendahuluan, score_teori, score_pembahasan, score_presentasi, score_materi)
    values ('ujian_laporan', ${magangId}, 'penguji_1', ${dosenId}, 80, 80, 80, 80, 80)`)
})

// The eight weights, in the order of the aspects: pembimbing format, bimbingan, ketepatan; penguji pendahuluan, teori,
// pembahasan, presentasi, materi
const setWeights = (table: 'magang' | 'tugas_akhir', id: string, w: number[]) => ownerDb.execute(sql`update ${sql.raw(table)} set weight_format = ${w[0]}, weight_bimbingan = ${w[1]},
  weight_ketepatan = ${w[2]}, weight_pendahuluan = ${w[3]}, weight_teori = ${w[4]}, weight_pembahasan = ${w[5]}, weight_presentasi = ${w[6]}, weight_materi = ${w[7]} where id = ${id}`)

test('weights are all null, or all set with the pembimbing three summing to 100 and the penguji five too', async () => {
  const { magangId, taId } = await setup()
  await ownerDb.execute(sql`update magang set weight_format = null where id = ${magangId}`)
  await rejects(ownerDb.execute(sql`update magang set weight_format = 100 where id = ${magangId}`), '23514', 'magang_weights')
  await rejects(setWeights('magang', magangId, [40, 30, 29, 20, 20, 20, 20, 20]), '23514', 'magang_weights')
  await rejects(setWeights('magang', magangId, [40, 30, 30, 20, 20, 20, 20, 21]), '23514', 'magang_weights')
  // Each role's sum on its own: 140 + 60 is 200 too, but not 100 and 100
  await rejects(setWeights('magang', magangId, [40, 30, 70, 20, 20, 20, 0, 0]), '23514', 'magang_weights')
  await rejects(setWeights('magang', magangId, [120, -20, 0, 20, 20, 20, 20, 20]), '23514', 'magang_weights')
  await setWeights('magang', magangId, [40, 30, 30, 20, 20, 20, 20, 20])
  await rejects(ownerDb.execute(sql`update tugas_akhir set weight_materi = 20 where id = ${taId}`), '23514', 'tugas_akhir_weights')
  await rejects(setWeights('tugas_akhir', taId, [40, 30, 30, 20, 20, 20, 20, 19]), '23514', 'tugas_akhir_weights')
  await setWeights('tugas_akhir', taId, [100, 0, 0, 20, 20, 20, 20, 20])
})
