// Nilai ujian laporan magang by three dosen: Staf Akademik picks penguji 1 and 2 and
// enters or fixes any grader's five parts (PATCH /api/magang/nilai); a dosen saves only their own (PATCH /api/me/nilai).
// The tugas akhir's graders are in test/tugas-akhir.test.ts. What each status allows is in test/transition-table.ts.
import { expect, test } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { countingQueries } from '../src/lib/query-count.ts'
import { writeTemplate } from '../src/lib/spreadsheet.ts'
import { studentNilaiOf } from '../src/modules/magang/grades.ts'
import { NILAI_COLUMNS } from '../src/modules/magang/nilai-import.ts'
import { examGrades, magang } from '../src/modules/magang/schema.ts'
import { enrollments } from '../src/modules/offerings/schema.ts'
import { aspects, call, cookieFor, createUser, gradeExam, graduateWithNilai, lanjutBody, loginAs, makeCourse, makeDosen, makePartner, makeStudent, makeTerm, ownerDb, readXlsx, sheetFile, studentView, tookCourse, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const pb = (v: number | null) => aspects('pembimbing', v)
const pg = (v: number | null) => aspects('penguji_1', v)
const W = { pembimbing: { format: 40, bimbingan: 30, ketepatan: 30 }, penguji: { pendahuluan: 20, teori: 20, pembahasan: 20, presentasi: 20, materi: 20 } }
// The last aspect on a grader's row: the pembimbing's ketepatan, a penguji's materi
const lastPart = (g: typeof examGrades.$inferSelect) => (g.role === 'pembimbing' ? g.scoreKetepatan : g.scoreMateri)

// Back from the tempat magang with the laporan in: Kembali, then Unggah laporan akhir
async function withLaporan(nim: string, supervisorId?: string) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: supervisorId ?? (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  return s
}
// Back from the tempat magang (Kembali), no laporan yet
async function returned(nim: string, supervisorId?: string) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: supervisorId ?? (await makeDosen()).id })
  expect((await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [s.profileId] } } })).status).toBe(200)
  return s
}
const save = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, exam: 'ujian_laporan', ...json } })
const error = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]
const magangOf = async (profileId: string) => firstRow(await db.select().from(magang).where(eq(magang.studentProfileId, profileId)))
const gradesOf = async (magangId: string) => db.select().from(examGrades).where(eq(examGrades.magangId, magangId)).orderBy(examGrades.role)
const nilaiLogs = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.nilai_saved')).orderBy(auditLogs.id)

test('staff pick penguji 1 and 2 before the laporan is in, then the parts once it is; the answer is the student\'s nilai', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const s = await returned('24FBS1001', pembimbing.id)
  const [p1, p2] = [await makeDosen({ name: 'Bu Sari' }), await makeDosen({ name: 'Pak Made' })]
  const first = await save(s.profileId, { role: 'penguji_1', dosenId: p1.id })
  expect(first.status).toBe(200)
  expect(await save(s.profileId, { role: 'penguji_2', dosenId: p2.id }).then((r) => r.json())).toEqual({
    ujianLaporan: {
      weights: W, average: null, done: 0,
      graders: [
        { role: 'pembimbing', dosen: { id: pembimbing.id, name: 'Pak Budi' }, scores: pb(null), result: null },
        { role: 'penguji_1', dosen: { id: p1.id, name: 'Bu Sari' }, scores: pg(null), result: null },
        { role: 'penguji_2', dosen: { id: p2.id, name: 'Pak Made' }, scores: pg(null), result: null },
      ],
    },
    ujianLaporanLocked: null,
    tugasAkhir: null,
  })
  // A pick fills no part and freezes no weights
  const m = await magangOf(s.profileId)
  expect(m.weightFormat).toBeNull()
  expect((await gradesOf(m.id)).map((g) => [g.role, g.dosenId, g.scoredById])).toEqual([['penguji_1', p1.id, null], ['penguji_2', p2.id, null]])
})

test('parts need the magang ended Kembali and the laporan in, and a penguji picked first', async () => {
  const training = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const res = await save(training.profileId, { role: 'pembimbing', scores: pb(80) })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'MAGANG_BELUM_KEMBALI', message: 'Masih magang. Catat Kembali dari tempat magang dulu, lalu isi nilainya.' }])
  // A pick waits for the Kembali too, as the penguji did before (refusal order of the old Simpan nilai)
  expect(await error(await save(training.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id }))).toEqual([409, 'MAGANG_BELUM_KEMBALI'])
  const never = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  expect(await error(await save(never.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id }))).toEqual([409, 'MAGANG_BELUM_KEMBALI'])
  // A magang that ended Berhenti has no ujian: only Kembali counts
  const stopped = await makeStudent({ nim: '24FBS1005', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await call(app, 'POST', '/api/students/bulk-status', { cookie: await cookieFor(app), json: { target: { ids: [stopped.profileId] }, status: 'cuti', reason: 'Sakit' } })).status).toBe(200)
  expect((await magangOf(stopped.profileId)).endedAs).toBe('berhenti')
  const berhenti = await save(stopped.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id })
  expect([berhenti.status, (await berhenti.json()).error]).toEqual([409, { code: 'MAGANG_BELUM_KEMBALI', message: 'Belum ada magang yang selesai (Kembali dari tempat magang), jadi belum ada nilai untuk diisi.' }])
  // Lulus is said first, also for one with no magang here
  const alumni = await makeStudent({ nim: '24FBS1006', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  expect(await error(await save(alumni.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id }))).toEqual([409, 'NILAI_TERKUNCI'])

  const back = await returned('24FBS1003')
  const noLaporan = await save(back.profileId, { role: 'pembimbing', scores: { format: 80 } })
  expect([noLaporan.status, (await noLaporan.json()).error]).toEqual([409, { code: 'LAPORAN_BELUM_ADA', message: 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu, lalu isi nilai ujian laporan magang.' }])
  // Someone who is no dosen is said before the missing laporan
  expect(await error(await save(back.profileId, { role: 'penguji_1', dosenId: never.userId, scores: pg(80) }))).toEqual([400, 'NOT_A_LECTURER'])

  const s = await withLaporan('24FBS1004')
  const noPenguji = await save(s.profileId, { role: 'penguji_2', scores: { materi: 70 } })
  expect([noPenguji.status, (await noPenguji.json()).error]).toEqual([409, { code: 'PENGUJI_BELUM_ADA', message: 'Pilih dosen Penguji 2 dulu, lalu isi nilainya.' }])
  // The pembimbing is the magang's own dosen pembimbing: nothing to pick
  expect((await save(s.profileId, { role: 'pembimbing', scores: { ketepatan: 70 } })).status).toBe(200)
  // Picking and the parts in one save
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id, scores: pg(75) })).status).toBe(200)
  expect(await gradesOf((await magangOf(s.profileId)).id)).toHaveLength(2)
})

test('the three graders are different people; a refused save writes nothing', async () => {
  const pembimbing = await makeDosen()
  const s = await withLaporan('24FBS1001', pembimbing.id)
  const [a, b] = [await makeDosen(), await makeDosen()]
  const same = await save(s.profileId, { role: 'penguji_1', dosenId: pembimbing.id })
  expect([same.status, (await same.json()).error]).toEqual([409, { code: 'DOSEN_SAMA', message: 'Dosen ini sudah menjadi Pembimbing ujian laporan magang. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.' }])
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: a.id, scores: pg(80) })).status).toBe(200)
  expect(await error(await save(s.profileId, { role: 'penguji_2', dosenId: a.id }))).toEqual([409, 'DOSEN_SAMA'])
  expect((await save(s.profileId, { role: 'penguji_2', dosenId: b.id })).status).toBe(200)
  // Penguji 1 changed to the one who is penguji 2 (Review Focus 2): refused, and penguji 1 keeps their parts
  const before = await gradesOf((await magangOf(s.profileId)).id)
  const logs = (await nilaiLogs()).length
  expect(await error(await save(s.profileId, { role: 'penguji_1', dosenId: b.id }))).toEqual([409, 'DOSEN_SAMA'])
  expect(await error(await save(s.profileId, { role: 'penguji_1', dosenId: pembimbing.id }))).toEqual([409, 'DOSEN_SAMA'])
  expect(await gradesOf((await magangOf(s.profileId)).id)).toEqual(before)
  expect(await nilaiLogs()).toHaveLength(logs)
  // The same dosen again is no change
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: a.id })).status).toBe(200)
  expect(await nilaiLogs()).toHaveLength(logs)
})

test('a new dosen for a grader clears their parts in the same save; removing one with parts is refused, without parts the row goes', async () => {
  const s = await withLaporan('24FBS1001')
  const [a, b] = [await makeDosen({ name: 'Bu Sari' }), await makeDosen({ name: 'Pak Made' })]
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: a.id, scores: pg(80) })).status).toBe(200)
  const m = await magangOf(s.profileId)
  const changed = await save(s.profileId, { role: 'penguji_1', dosenId: b.id })
  expect((await changed.json()).ujianLaporan.graders[1]).toEqual({ role: 'penguji_1', dosen: { id: b.id, name: 'Pak Made' }, scores: pg(null), result: null })
  const row = firstRow(await gradesOf(m.id))
  expect([row.dosenId, row.scorePendahuluan, row.scoredById, row.scoredAt]).toEqual([b.id, null, null, null])
  // One audit row for the change, with the parts it cleared
  const log = (await nilaiLogs()).at(-1)!
  expect([log.entityType, log.entityId, log.before, log.after]).toEqual(['student', s.profileId,
    { exam: 'ujian_laporan', role: 'penguji_1', dosenId: a.id, ...pg(80) },
    { exam: 'ujian_laporan', role: 'penguji_1', magangId: m.id, dosenId: b.id, ...pg(null) }])

  expect((await save(s.profileId, { role: 'penguji_1', scores: { pembahasan: 60 } })).status).toBe(200)
  const removed = await save(s.profileId, { role: 'penguji_1', dosenId: null })
  expect([removed.status, (await removed.json()).error]).toEqual([409, { code: 'NILAI_ADA', message: 'Penguji 1 sudah mengisi nilai. Kosongkan nilainya dulu, lalu hapus dosennya.' }])
  // Emptied, the dosen can go, and the row with them
  expect((await save(s.profileId, { role: 'penguji_1', scores: { pembahasan: null } })).status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: null })).status).toBe(200)
  expect(await gradesOf(m.id)).toEqual([])
})

test('the weights are frozen on the magang at its first saved part and never changed by a later save', async () => {
  const s = await withLaporan('24FBS1001')
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id })).status).toBe(200)
  const m = await magangOf(s.profileId)
  expect(m.weightFormat).toBeNull()
  expect((await save(s.profileId, { role: 'pembimbing', scores: { format: 90 } })).status).toBe(200)
  const frozen = await magangOf(s.profileId)
  expect([frozen.weightFormat, frozen.weightBimbingan, frozen.weightKetepatan, frozen.weightPendahuluan, frozen.weightTeori, frozen.weightPembahasan, frozen.weightPresentasi, frozen.weightMateri]).toEqual([40, 30, 30, 20, 20, 20, 20, 20])
  // Set by hand as if the constants had changed since: a later save keeps them, and results use them
  await ownerDb.execute(sql`update magang set weight_format = 50, weight_bimbingan = 0, weight_ketepatan = 50 where id = ${m.id}`)
  const later = await (await save(s.profileId, { role: 'pembimbing', scores: { bimbingan: 10, ketepatan: 70 } })).json()
  const after = await magangOf(s.profileId)
  expect([after.weightFormat, after.weightBimbingan, after.weightKetepatan]).toEqual([50, 0, 50])
  expect(later.ujianLaporan.weights).toEqual({ pembimbing: { format: 50, bimbingan: 0, ketepatan: 50 }, penguji: W.penguji })
  expect(later.ujianLaporan.graders[0]).toMatchObject({ role: 'pembimbing', result: 80 })
})

// SPI's forms: the pembimbing grades three aspects, each penguji five
test('the pembimbing result weighs format 40, bimbingan 30, ketepatan 30', async () => {
  const s = await withLaporan('24FBS1001')
  const res = await save(s.profileId, { role: 'pembimbing', scores: { format: 90, bimbingan: 80, ketepatan: 70 } })
  expect(res.status).toBe(200)
  expect((await res.json()).ujianLaporan.graders[0]).toMatchObject({ scores: { format: 90, bimbingan: 80, ketepatan: 70 }, result: 81 })
})

test('a penguji result is the mean of five aspects', async () => {
  const s = await withLaporan('24FBS1001')
  const res = await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id, scores: { pendahuluan: 80, teori: 85, pembahasan: 90, presentasi: 75, materi: 70 } })
  expect(res.status).toBe(200)
  expect((await res.json()).ujianLaporan.graders[1].result).toBe(80)
})

test('a penguji aspect sent for the pembimbing is refused', async () => {
  const pembimbing = await makeDosen()
  const penguji = await makeDosen()
  const s = await withLaporan('24FBS1001', pembimbing.id)
  const res = await save(s.profileId, { role: 'pembimbing', scores: { format: 80, teori: 80 } })
  const { error: e } = await res.json()
  expect([res.status, e.code]).toEqual([422, 'ASPEK_SALAH'])
  expect(e.message).toContain('Konsep dan landasan teori')
  expect(e.message).toContain('Penguji')
  // The other way round, and null counts as sent: nothing is written
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: penguji.id, scores: { ketepatan: null } })).status).toBe(422)
  expect(await gradesOf((await magangOf(s.profileId)).id)).toEqual([])
  expect(await nilaiLogs()).toEqual([])
  // A dosen sending the other role's aspect from their own page gets the same refusal
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: penguji.id })).status).toBe(200)
  const own = await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, penguji), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', scores: { format: 80 } } })
  expect([own.status, (await own.json()).error]).toEqual([422, { code: 'ASPEK_SALAH', message: 'Kesesuaian format diisi oleh Pembimbing, bukan Penguji 1.' }])
})

test('the average waits for every aspect of all three', async () => {
  const s = await withLaporan('24FBS1001')
  expect((await save(s.profileId, { role: 'pembimbing', scores: { format: 80, bimbingan: 80, ketepatan: 80 } })).status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id, scores: { pendahuluan: 80, teori: 80, pembahasan: 80, presentasi: 80, materi: 80 } })).status).toBe(200)
  const four = await save(s.profileId, { role: 'penguji_2', dosenId: (await makeDosen()).id, scores: { pendahuluan: 80, teori: 80, pembahasan: 80, presentasi: 80 } })
  expect((await four.json()).ujianLaporan).toMatchObject({ average: null, done: 2 })
  const all3 = await save(s.profileId, { role: 'penguji_2', scores: { materi: 80 } })
  expect((await all3.json()).ujianLaporan).toMatchObject({ average: 80, done: 3 })
})

test('weights freeze at the first saved aspect', async () => {
  const s = await withLaporan('24FBS1001')
  const m = await magangOf(s.profileId)
  expect((await save(s.profileId, { role: 'pembimbing', scores: { format: 90 } })).status).toBe(200)
  expect([...await ownerDb.execute(sql`select weight_format, weight_materi from magang where id = ${m.id}`)]).toEqual([{ weight_format: 40, weight_materi: 20 }])
})

test('one save is one audit row naming the exam, the role and only what changed; the same values again write none', async () => {
  const s = await withLaporan('24FBS1001')
  const staf = await createUser({ roles: ['staf_akademik'], name: 'Bu Staf' })
  const cookie = await loginAs(app, staf)
  const res = await call(app, 'PATCH', '/api/magang/nilai', { cookie, json: { studentProfileId: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', scores: { format: 80, bimbingan: 76.25 } } })
  expect(res.status).toBe(200)
  const m = await magangOf(s.profileId)
  const row = firstRow(await gradesOf(m.id))
  expect([row.scoredById, row.scoredAt]).toEqual([staf.id, expect.any(Date)])
  expect((await call(app, 'PATCH', '/api/magang/nilai', { cookie, json: { studentProfileId: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', scores: { format: 80, bimbingan: 76.25 } } })).status).toBe(200)
  const logs = await nilaiLogs()
  expect(logs.map((l) => [l.actorId, l.entityType, l.entityId, l.before, l.after])).toEqual([
    [staf.id, 'student', s.profileId, { exam: 'ujian_laporan', role: 'pembimbing', format: null, bimbingan: null }, { exam: 'ujian_laporan', role: 'pembimbing', magangId: m.id, format: 80, bimbingan: 76.25 }],
  ])
  // Every part emptied: the row goes, and who scored it with it
  expect((await save(s.profileId, { role: 'pembimbing', scores: { format: null, bimbingan: null } })).status).toBe(200)
  expect(await gradesOf(m.id)).toEqual([])
})

test('the body: parts 0 to 100 with at most two decimals, an active dosen, no dosen for the ujian laporan pembimbing, only its own fields', async () => {
  const s = await withLaporan('24FBS1001')
  for (const format of [-1, 100.5, 70.125, '80']) expect((await save(s.profileId, { role: 'pembimbing', scores: { format } })).status, String(format)).toBe(422)
  for (const format of [0, 100, 54.99]) expect((await save(s.profileId, { role: 'pembimbing', scores: { format } })).status, String(format)).toBe(200)
  expect(await error(await save(s.profileId, { role: 'pembimbing', dosenId: (await makeDosen()).id }))).toEqual([422, 'VALIDATION_ERROR'])
  for (const json of [{ role: 'penguji_3' }, { exam: 'skripsi', role: 'pembimbing' }, { role: 'pembimbing', scores: { nilai: 80 } }, { role: 'pembimbing', magangScore: 80 }]) {
    expect((await save(s.profileId, json)).status, JSON.stringify(json)).toBe(422)
  }
  const staf = await createUser({ roles: ['staf_akademik'], name: 'Bu Staf' })
  const wrong = await save(s.profileId, { role: 'penguji_1', dosenId: staf.id })
  expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen({ name: 'Pak Lama', isActive: false })).id })).status).toBe(400)
})

test('only Staf Akademik saves nilai here, and an unknown student is not found', async () => {
  const s = await withLaporan('24FBS1001')
  for (const role of ['dosen', 'pimpinan', 'admin_sistem'] as const) {
    expect((await call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app, role), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', scores: { ketepatan: 80 } } })).status, role).toBe(403)
  }
  expect(await error(await save('00000000-0000-4000-8000-000000000000', { role: 'pembimbing', scores: { ketepatan: 80 } }))).toEqual([404, 'STUDENT_NOT_FOUND'])
})

test('a dosen saves only their own row: the pembimbing theirs, a penguji theirs; anyone else is not found', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const [p1, p2, other] = [await makeDosen(), await makeDosen(), await makeDosen()]
  const s = await withLaporan('24FBS1001', pembimbing.id)
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: p1.id, scores: pg(70) })).status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_2', dosenId: p2.id })).status).toBe(200)
  const give = async (dosen: { email: string; password: string }, json: object) => call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, dosen), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', ...json } })

  const mine = await give(pembimbing, { scores: pb(80) })
  expect([mine.status, await mine.json()]).toEqual([200, { role: 'pembimbing', weights: W.pembimbing, scores: pb(80), result: 80, average: null, done: 2 }])
  // Penguji 2 saves penguji 2's parts only; once the three are in, the average comes with it
  const last = await give(p2, { scores: { ...pg(90), materi: 60 } })
  expect(await last.json()).toEqual({ role: 'penguji_2', weights: W.penguji, scores: { ...pg(90), materi: 60 }, result: 84, average: 78, done: 3 })
  const m = await magangOf(s.profileId)
  expect((await gradesOf(m.id)).map((g) => [g.role, lastPart(g), g.scoredById])).toEqual([['pembimbing', '80.00', pembimbing.id], ['penguji_1', '70.00', expect.any(String)], ['penguji_2', '60.00', p2.id]])
  // Another dosen, or a student they don't grade, or an exam they aren't on: not found, nothing changes
  expect(await error(await give(other, { scores: pg(10) }))).toEqual([404, 'STUDENT_NOT_FOUND'])
  expect(await error(await give(p1, { exam: 'tugas_akhir', scores: pg(10) }))).toEqual([404, 'STUDENT_NOT_FOUND'])
  // The role and the dosen are not theirs to send
  for (const json of [{ role: 'penguji_1', scores: pg(10) }, { dosenId: other.id, scores: pg(10) }, { scores: pg(10), magangScore: 10 }]) expect((await give(p1, json)).status, JSON.stringify(json)).toBe(422)
  expect((await gradesOf(m.id)).map((g) => lastPart(g))).toEqual(['80.00', '70.00', '60.00'])
  // Only dosen use the dosen route
  expect((await call(app, 'PATCH', '/api/me/nilai', { cookie: await cookieFor(app), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', scores: pg(10) } })).status).toBe(403)
})

// SAK-35: a new dosen clears the role's aspects, so the swap carries what the dialog showed, and a save made since is kept
test('swapping a penguji whose nilai were saved after the dialog opened is refused; with none saved it goes through', async () => {
  const s = await withLaporan('24FBS1001')
  const [pakA, pakB] = [await makeDosen({ name: 'Pak A' }), await makeDosen({ name: 'Pak B' })]
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: pakA.id })).status).toBe(200)
  // The dialog opened here, Pak A's boxes empty; then Pak A saved his five aspects on the dosen portal
  const shown = pg(null)
  expect((await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pakA), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', scores: pg(85) } })).status).toBe(200)
  const swap = await save(s.profileId, { role: 'penguji_1', dosenId: pakB.id, before: shown })
  expect([swap.status, (await swap.json()).error.code]).toEqual([409, 'NILAI_BERUBAH'])
  const m = await magangOf(s.profileId)
  expect((await gradesOf(m.id)).map((g) => [g.role, g.dosenId, lastPart(g)])).toEqual([['penguji_1', pakA.id, '85.00']])
  // Another student whose penguji saved nothing: the swap goes through with the same empty `before`
  const t = await withLaporan('24FBS1002')
  expect((await save(t.profileId, { role: 'penguji_1', dosenId: pakA.id })).status).toBe(200)
  expect((await save(t.profileId, { role: 'penguji_1', dosenId: pakB.id, before: shown })).status).toBe(200)
  expect((await gradesOf((await magangOf(t.profileId)).id)).map((g) => g.dosenId)).toEqual([pakB.id])
})

test('a save sending `before` is refused when the aspect changed since (NILAI_BERUBAH), for staff and the dosen alike', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const s = await withLaporan('24FBS1001', pembimbing.id)
  const give = async (json: object) => call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pembimbing), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', ...json } })
  // The dosen opened the form on an empty row; Staf Akademik saved 70 meanwhile
  expect((await save(s.profileId, { role: 'pembimbing', scores: { ketepatan: 70 } })).status).toBe(200)
  const stale = await give({ scores: { ketepatan: 85 }, before: { ketepatan: null } })
  expect([stale.status, (await stale.json()).error]).toEqual([409, {
    code: 'NILAI_BERUBAH', message: 'Nilai Ketepatan waktu Pembimbing baru diubah orang lain (sekarang 70). Periksa nilainya, lalu simpan lagi. Tidak ada yang disimpan.',
  }])
  // Staf Akademik's own stale form too
  expect(await error(await save(s.profileId, { role: 'pembimbing', scores: { ketepatan: 60 }, before: { ketepatan: null } }))).toEqual([409, 'NILAI_BERUBAH'])
  const m = await magangOf(s.profileId)
  expect((await gradesOf(m.id)).map((g) => lastPart(g))).toEqual(['70.00'])
  // From what is stored now it goes through; without `before` a save replaces, as before
  expect((await give({ scores: { ketepatan: 85 }, before: { ketepatan: 70 } })).status).toBe(200)
  expect((await save(s.profileId, { role: 'pembimbing', scores: { ketepatan: 90 } })).status).toBe(200)
})

test('locked once Lulus, for staff and the dosen alike', async () => {
  const pembimbing = await makeDosen()
  const s = await withLaporan('24FBS1001', pembimbing.id)
  await graduateWithNilai(app, s.profileId)
  const staff = await save(s.profileId, { role: 'pembimbing', scores: { ketepatan: 50 } })
  expect([staff.status, (await staff.json()).error]).toEqual([409, { code: 'NILAI_TERKUNCI', message: 'Sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.' }])
  expect(await error(await save(s.profileId, { role: 'penguji_1', dosenId: (await makeDosen()).id }))).toEqual([409, 'NILAI_TERKUNCI'])
  const dosen = await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pembimbing), json: { studentProfileId: s.profileId, exam: 'ujian_laporan', scores: { ketepatan: 50 } } })
  expect(await error(dosen)).toEqual([409, 'NILAI_TERKUNCI'])
})

// A dosen's Nilai list: one item per student per exam they grade, with their own parts only
test('a dosen sees one item per exam they grade, with their own role and parts, and downloads the documents', async () => {
  const x = await makeDosen({ name: 'Pak Budi' })
  const [y, z, other] = [await makeDosen({ name: 'Bu Sari' }), await makeDosen({ name: 'Pak Made' }), await makeDosen({ name: 'Pak Lain' })]
  // D3: x is the ujian laporan pembimbing and tugas akhir penguji 1
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: x.id })
  const [asX, asY, asOther] = [await loginAs(app, x), await loginAs(app, y), await loginAs(app, other)]
  const list = async (cookie: string) => { const r = await call(app, 'GET', '/api/me/nilai-students', { cookie }); const j = await r.json(); if (r.status !== 200) throw new Error(JSON.stringify(j)); return j }
  const download = (cookie: string, id: string, doc = 'laporan') => call(app, 'GET', `/api/me/nilai-students/${id}/${doc}`, { cookie })

  // Back from magang, the laporan not in: the pembimbing is listed (nothing to open yet), a picked penguji is not
  const back = await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [s.profileId] } } })
  expect(back.status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_1', dosenId: y.id })).status).toBe(200)
  expect((await list(asX)).items).toMatchObject([{ id: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', document: null, scores: pb(null), done: 0, average: null }])
  expect((await list(asY)).items).toEqual([])
  expect((await download(asY, s.profileId)).status).toBe(404)
  // toGrade, the Beranda's count: rows still missing this dosen's parts whose document is in
  expect((await list(asX)).toGrade).toBe(0)

  // The laporan in: penguji 1 is listed, with the laporan as a download through the API
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  expect((await list(asY)).items).toMatchObject([{ exam: 'ujian_laporan', role: 'penguji_1', weights: W.penguji, document: { url: `/api/me/nilai-students/${s.profileId}/laporan` } }])
  expect([(await list(asX)).toGrade, (await list(asY)).toGrade]).toEqual([1, 1])
  expect((await save(s.profileId, { role: 'penguji_2', dosenId: z.id })).status).toBe(200)
  expect((await save(s.profileId, { role: 'pembimbing', scores: pb(60) })).status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_1', scores: pg(80) })).status).toBe(200)
  expect((await save(s.profileId, { role: 'penguji_2', scores: pg(100) })).status).toBe(200)
  // Own parts and result, the exam's average once all three are in
  expect((await list(asY)).items[0]).toMatchObject({ scores: pg(80), result: 80, average: 80, done: 3 })
  expect([(await list(asX)).toGrade, (await list(asY)).toGrade]).toEqual([0, 0])
  expect((await list(asX)).items[0]).toMatchObject({ scores: pb(60), result: 60, average: 80, done: 3 })

  // Tugas akhir: its graders are listed once the document is in; x is both pembimbing and penguji 1 of this student
  const ta = await app.request('/api/magang/tugas-akhir', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body: (() => { const b = new FormData(); b.set('studentProfileId', s.profileId); b.set('file', new File([PDF], 'ta.pdf')); return b })() })
  expect(ta.status).toBe(200)
  const pickTa = async (role: string, dosenId: string, scores?: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId: s.profileId, exam: 'tugas_akhir', role, dosenId, ...(scores && { scores }) } })
  expect((await pickTa('penguji_1', x.id, { pendahuluan: 50 })).status).toBe(200)
  expect((await pickTa('pembimbing', y.id)).status).toBe(200)
  const mine = (await list(asX)).items as { exam: string; role: string; scores: object; document: { url: string } | null }[]
  expect(mine.map((i) => [i.exam, i.role]).sort()).toEqual([['tugas_akhir', 'penguji_1'], ['ujian_laporan', 'pembimbing']])
  const taItem = mine.find((i) => i.exam === 'tugas_akhir')!
  expect(taItem).toMatchObject({ scores: { ...pg(null), pendahuluan: 50 }, result: null, average: null, done: 0, document: { url: `/api/me/nilai-students/${s.profileId}/tugas-akhir` } })
  // The one still missing parts first
  expect(defined(mine[0]).exam).toBe('tugas_akhir')
  expect((await list(asY)).items.map((i: { exam: string; role: string }) => [i.exam, i.role])).toEqual([['tugas_akhir', 'pembimbing'], ['ujian_laporan', 'penguji_1']])
  expect((await list(asX)).total).toBe(2)
  expect((await list(asX)).toGrade).toBe(1)

  // Either document for a dosen listed on either exam; nothing for anyone else or for staff
  for (const doc of ['laporan', 'tugas-akhir']) {
    const res = await download(asX, s.profileId, doc)
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'application/pdf'])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  }
  expect((await list(asOther)).items).toEqual([])
  expect((await download(asOther, s.profileId)).status).toBe(404)
  expect((await download(await cookieFor(app), s.profileId)).status).toBe(403)

  // They give only their own nilai, and the answer carries no one else's
  const give = await call(app, 'PATCH', '/api/me/nilai', { cookie: asX, json: { studentProfileId: s.profileId, exam: 'tugas_akhir', scores: pg(70) } })
  expect(await give.json()).toMatchObject({ role: 'penguji_1', scores: pg(70), result: 70 })
  expect((await list(asX)).items.find((i: { exam: string }) => i.exam === 'tugas_akhir')).toMatchObject({ result: 70, done: 1, average: null })
  expect((await list(asX)).toGrade).toBe(0)
})

test('a student leaves the dosen list once Lulus, and the nilai are locked for the dosen too', async () => {
  const pembimbing = await makeDosen()
  const graded = await withLaporan('24FBS1001', pembimbing.id)
  const todo = await withLaporan('24FBS1002', pembimbing.id)
  // Still on magang: nothing to grade yet, so not listed
  await makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: pembimbing.id })
  const as = await loginAs(app, pembimbing)
  const nims = async () => ((await (await call(app, 'GET', '/api/me/nilai-students', { cookie: as })).json()).items as { nim: string }[]).map((i) => i.nim)
  // A student with all three results leaves the incomplete ones first: 24FBS1001 is complete, so it sorts after
  expect((await gradeExam(app, graded.profileId, 'ujian_laporan', 70)).status).toBe(200)
  expect(await nims()).toEqual(['24FBS1002', '24FBS1001'])
  await graduateWithNilai(app, todo.profileId)
  expect(await nims()).toEqual(['24FBS1001'])
  const locked = await call(app, 'PATCH', '/api/me/nilai', { cookie: as, json: { studentProfileId: todo.profileId, exam: 'ujian_laporan', scores: pb(90) } })
  expect([locked.status, (await locked.json()).error.code]).toEqual([409, 'NILAI_TERKUNCI'])
})

test('the Nilai filter finds students back from magang with a nilai missing, one at 0, or passed, with its counts', async () => {
  const missing = await withLaporan('24FBS1001')
  const failed = await withLaporan('24FBS1002')
  const passed = await withLaporan('24FBS1003')
  expect((await gradeExam(app, failed.profileId, 'ujian_laporan', 0)).status).toBe(200)
  expect((await gradeExam(app, passed.profileId, 'ujian_laporan', 30)).status).toBe(200)
  expect((await save(missing.profileId, { role: 'pembimbing', scores: pb(90) })).status).toBe(200)
  const page = async (query: string) => studentView(app, query, await cookieFor(app))
  const ids = async (query: string) => (await page(query)).items.map((i: { id: string }) => i.id)
  expect(await ids('nilai=belum')).toEqual([missing.profileId])
  expect(await ids('nilai=gagal')).toEqual([failed.profileId])
  expect(await ids('nilai=lulus')).toEqual([passed.profileId])
  expect((await page('')).facets.nilai).toEqual([{ value: 'belum', count: 1 }, { value: 'gagal', count: 1 }, { value: 'lulus', count: 1 }])
  // Back without the laporan: the nilai ujian laporan magang can't be given yet
  const back = await makeStudent({ nim: '24FBS1004', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [back.profileId] } } })).status).toBe(200)
  expect(await ids('nilai=belum')).toContain(back.profileId)
})

// Luluskan also needs every mata kuliah passed (2026-11-29): the Nilai filter, the dashboard's siap diluluskan count with
// it, and the student's own answers read the same check
test('the Nilai filter and the student\'s courseGaps count a mata kuliah final that is 0 or missing', async () => {
  const s = await withLaporan('24FBS1001')
  expect((await gradeExam(app, s.profileId, 'ujian_laporan')).status).toBe(200)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const row = await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: 0 })
  const cookie = await cookieFor(app)
  const ids = async (query: string) => (await (await call(app, 'GET', `/api/students?${query}`, { cookie })).json()).items.map((i: { id: string }) => i.id)
  const gaps = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).json()).courseGaps
  const setScore = (v: string | null) => db.update(enrollments).set({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v }).where(eq(enrollments.id, row.enrollmentId))
  expect(await ids('nilai=gagal')).toEqual([s.profileId])
  expect(await gaps()).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: 0 }])
  await setScore(null)
  expect(await ids('nilai=belum')).toEqual([s.profileId])
  expect(await gaps()).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: null }])
  await setScore('80')
  expect(await ids('nilai=lulus')).toEqual([s.profileId])
  expect(await gaps()).toEqual([])
})

// The nilai import: one row per student, exam and grader, each a Simpan nilai (applyGrade)
const HEAD = ['NIM', 'Program', 'Ujian', 'Peran', 'Dosen', 'Kesesuaian format', 'Keaktifan bimbingan', 'Ketepatan waktu', 'Pendahuluan', 'Konsep dan landasan teori',
  'Pembahasan, kesimpulan & saran', 'Cara presentasi', 'Penguasaan materi']
const importNilai = async (file: File, dryRun = false) => upload(app, `/api/magang/nilai/import${dryRun ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file })
const UL = 'Ujian laporan magang'
// The eight aspect cells of a pembimbing row (its three filled) and of a penguji row (its five)
const PB = (v: string | null) => [v, v, v, null, null, null, null, null]
const PG = (v: string | null) => [null, null, null, v, v, v, v, v]

test('the nilai import: a row per grader, the dosen by name; every row is checked, then all go in or none; an empty cell leaves the value as it is', async () => {
  const a = await withLaporan('24FBS1001', (await makeDosen({ name: 'Pak Budi' })).id)
  const b = await withLaporan('24FBS1002')
  // Back from magang without the laporan: a penguji can be picked, no part entered
  const back = await returned('24FBS1003')
  const sari = await makeDosen({ name: 'Ibu Made Sari' })
  await makeDosen({ name: 'Pak Made' })
  await makeDosen({ name: 'Pak Lama', isActive: false })
  expect((await save(b.profileId, { role: 'penguji_1', dosenId: sari.id, scores: pg(70) })).status).toBe(200)

  const bad = await sheetFile([HEAD,
    ['24FBS1001', 'D1', UL, 'Penguji 1', 'Ibu Made Sari', null, null, null, '101', null, null, null, null],
    ['24FBS1001', 'D2', UL, 'Penguji 1', null, ...PG('80')],
    ['24FBS1002', 'D1', UL, 'Penguji 2', 'Pak Lama', ...PG('80')],
    ['24FBS1002', 'D1', 'Skripsi', 'Penguji 3', null, ...PG('80')],
    ['24FBS1003', 'D1', UL, 'Penguji 1', 'Pak Siapa', ...PG(null)],
    ['24FBS1002', 'D1', 'ujian laporan magang', 'penguji 2', null, ...PG(null)],
  ])
  const res = await importNilai(bad)
  expect(res.status).toBe(422)
  expect((await res.json()).error.details.errors).toEqual([
    { row: 2, column: 'Pendahuluan', message: 'Nilai harus angka 0 sampai 100, paling banyak dua angka di belakang koma' },
    { row: 3, column: 'NIM', message: 'Tidak ada mahasiswa 24FBS1001 di program D2' },
    { row: 4, column: 'Dosen', message: 'Dosen Pak Lama tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen lain, lalu impor lagi.' },
    { row: 5, column: 'Ujian', message: 'Ujian harus Ujian laporan magang atau Tugas akhir' },
    { row: 5, column: 'Peran', message: 'Peran harus Pembimbing, Penguji 1 atau Penguji 2' },
    { row: 6, column: 'Dosen', message: 'Tidak ada dosen bernama Pak Siapa di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.' },
    { row: 7, column: 'NIM', message: 'NIM 24FBS1002 D1 Ujian laporan magang Penguji 2 muncul lebih dari sekali' },
    { row: 7, column: 'Dosen', message: 'Baris ini tidak berisi dosen atau nilai' },
  ])
  // The rules of Simpan nilai name their row too, the Dosen column when it is about the dosen, and nothing is written
  const refused = await importNilai(await sheetFile([HEAD,
    ['24FBS1001', 'D1', UL, 'Penguji 1', 'Ibu Made Sari', ...PG('80')],
    ['24FBS1001', 'D1', UL, 'Pembimbing', 'Pak Made', ...PB('80')],
    ['24FBS1003', 'D1', UL, 'Penguji 1', 'Ibu Made Sari', ...PG('75')],
    ['24FBS1001', 'D1', UL, 'Penguji 2', 'Ibu Made Sari', ...PG(null)],
  ]))
  expect((await refused.json()).error.details.errors).toEqual([
    { row: 3, column: 'Dosen', message: 'Pembimbing ujian laporan magang adalah dosen pembimbing magangnya, Pak Budi. Kosongkan kolom Dosen, atau ganti dosen pembimbingnya dulu, lalu impor lagi.' },
    { row: 4, message: 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu, lalu isi nilai ujian laporan magang.' },
    { row: 5, column: 'Dosen', message: 'Dosen ini sudah menjadi Penguji 1 ujian laporan magang. Ketiga dosen penilainya harus orang yang berbeda. Pilih dosen lain, atau ganti dosen itu dulu lewat Isi nilai.' },
  ])
  expect(await gradesOf((await magangOf(a.profileId)).id)).toEqual([])

  const good = await sheetFile([HEAD,
    // The Dosen of the ujian laporan Pembimbing row may name the magang's own dosen pembimbing: nothing to change
    ['24FBS1001', 'd1', UL, 'Pembimbing', 'pak  budi', ...PB('80')],
    ['24FBS1001', 'D1', UL, 'Penguji 1', 'ibu made  sari', ...PG('82,5')],
    ['24FBS1001', 'D1', UL, 'Penguji 2', 'Pak Made', null, null, null, '90', '90', '90', '90', '60'],
    ['24FBS1002', 'D1', UL, 'Penguji 1', null, null, null, null, '60', null, null, null, null],
    ['24FBS1003', 'D1', UL, 'Penguji 1', 'Ibu Made Sari', ...PG(null)],
  ])
  // A check writes nothing and says how many would go in
  expect(await (await importNilai(good, true)).json()).toEqual({ imported: 5 })
  expect(await gradesOf((await magangOf(a.profileId)).id)).toEqual([])
  expect(await (await importNilai(good)).json()).toEqual({ imported: 5 })
  const nilai = async (id: string) => (await studentNilaiOf(db, id)).ujianLaporan!
  const na = await nilai(a.profileId)
  expect(na.graders.map((g) => [g.role, g.dosen?.name, g.result])).toEqual([['pembimbing', 'Pak Budi', 80], ['penguji_1', 'Ibu Made Sari', 82.5], ['penguji_2', 'Pak Made', 84]])
  expect([na.average, na.done]).toEqual([82.17, 3])
  // b's other parts stay: their cells were empty
  expect((await nilai(b.profileId)).graders[1]).toMatchObject({ dosen: { id: sari.id }, scores: { ...pg(70), pendahuluan: 60 } })
  expect((await nilai(back.profileId)).graders[1]).toMatchObject({ dosen: { id: sari.id }, scores: pg(null) })
  // Each row that changed something is audited as a Simpan nilai: b's own save, then a's three, b's and back's
  expect(await nilaiLogs()).toHaveLength(6)
})

// Every save of nilai, a laporan or a Lulus waits for the import's lock, so what it asks per row is how long they wait
test('the nilai import runs at most 9 queries a row: it does not read back the nilai it saved', async () => {
  await makeDosen({ name: 'Ibu Made Sari' })
  for (const n of [1, 2, 3, 4]) await withLaporan(`24FBS100${n}`)
  const cookie = await cookieFor(app)
  const queriesFor = async (students: number[]) => {
    const file = await sheetFile([HEAD, ...students.flatMap((n) => [[`24FBS100${n}`, 'D1', UL, 'Pembimbing', null, ...PB('80')], [`24FBS100${n}`, 'D1', UL, 'Penguji 1', 'Ibu Made Sari', ...PG('80')]])])
    const { result, queries } = await countingQueries(() => upload(app, '/api/magang/nilai/import', { cookie, file }))
    expect(await result.json()).toEqual({ imported: students.length * 2 })
    return queries
  }
  const [two, six] = [await queriesFor([1]), await queriesFor([2, 3, 4])]
  expect((six - two) / 4).toBeLessThanOrEqual(9)
})

test('the nilai template downloads with its columns, and only Staf Akademik imports', async () => {
  const res = await call(app, 'GET', '/api/magang/nilai/import-template', { cookie: await cookieFor(app) })
  expect((await readXlsx(res))[0]).toEqual(HEAD)
  expect((await upload(app, '/api/magang/nilai/import', { cookie: await cookieFor(app, 'dosen'), file: await sheetFile([HEAD]) })).status).toBe(403)
})

// SAK-24: a percent cell (85% is 0.85 in the file) is refused, not saved as 0.85
test('a nilai cell formatted as percent is refused', async () => {
  await withLaporan('24FBS1001')
  const res = await importNilai(await sheetFile([HEAD, ['24FBS1001', 'D1', UL, 'Pembimbing', null, 0.85, 80, 80, null, null, null, null, null]], 'nilai.xlsx', [[2, 6]]))
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [{ row: 2, column: 'Kesesuaian format', message: 'Sel ini berformat persen, jadi Excel menyimpan 85% sebagai 0,85. Ketik angkanya tanpa tanda %.' }]])
})

test('a penguji row with a pembimbing aspect is refused on that cell', async () => {
  await withLaporan('24FBS1001')
  const res = await importNilai(await sheetFile([HEAD, ['24FBS1001', 'D1', UL, 'Penguji 1', null, '80', null, null, null, null, null, null, null]]))
  expect(res.status).toBe(422)
  const [e] = (await res.json()).error.details.errors
  expect(e).toMatchObject({ row: 2, column: 'Kesesuaian format' })
  expect(e.message).toContain('Penguji')
})

test('a full file of three graders gives the average', async () => {
  const s = await withLaporan('24FBS1001', (await makeDosen({ name: 'Pak Budi' })).id)
  await makeDosen({ name: 'Ibu Made Sari' })
  await makeDosen({ name: 'Pak Made' })
  const res = await importNilai(await sheetFile([HEAD,
    ['24FBS1001', 'D1', UL, 'Pembimbing', null, ...PB('80')],
    ['24FBS1001', 'D1', UL, 'Penguji 1', 'Ibu Made Sari', ...PG('80')],
    ['24FBS1001', 'D1', UL, 'Penguji 2', 'Pak Made', ...PG('80')],
  ]))
  expect([res.status, await res.json()]).toEqual([200, { imported: 3 }])
  expect((await studentNilaiOf(db, s.profileId)).ujianLaporan!.average).toBe(80)
})

test('the template lists the eight aspects after Dosen', async () => {
  const rows = await readXlsx(new Response(await writeTemplate(NILAI_COLUMNS)))
  expect(rows[0]).toEqual(HEAD)
  expect(HEAD.slice(0, 5)).toEqual(['NIM', 'Program', 'Ujian', 'Peran', 'Dosen'])
})

test('a student\'s nilai: Staf Akademik and Pimpinan read every grader of both exams; an unknown student is not found', async () => {
  const s = await withLaporan('24FBS1001', (await makeDosen({ name: 'Pak Budi' })).id)
  expect((await gradeExam(app, s.profileId, 'ujian_laporan', 70)).status).toBe(200)
  for (const role of ['staf_akademik', 'pimpinan'] as const) {
    const res = await call(app, 'GET', `/api/students/${s.profileId}/nilai`, { cookie: await cookieFor(app, role) })
    expect([res.status, await res.json()]).toEqual([200, await studentNilaiOf(db, s.profileId)])
  }
  expect((await studentNilaiOf(db, s.profileId)).ujianLaporan).toMatchObject({ average: 70, done: 3 })
  expect((await call(app, 'GET', `/api/students/${s.profileId}/nilai`, { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/00000000-0000-4000-8000-000000000000/nilai', { cookie: await cookieFor(app) })).status).toBe(404)
})

// A D3 entry with no magang of its own counts the one of its D2 entry (latest_magang, SPI 2026-12-01)
// With `lulus` the D2 is graduated (Luluskan) before it goes on to D3
async function d2ToD3(o: { supervisorId?: string; lulus?: boolean } = {}) {
  const d2 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: o.supervisorId ?? (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', d2.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  if (o.lulus) await graduateWithNilai(app, d2.profileId)
  const res = await call(app, 'POST', `/api/students/${d2.profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level: 'd3' }) })
  expect(res.status).toBe(201)
  return { d2: d2.profileId, d3: ((await res.json()) as { id: string }).id }
}

test('a D3 entry grades the magang carried from its D2 entry, and both entries read it back', async () => {
  const pembimbing = await makeDosen()
  const { d2, d3 } = await d2ToD3({ supervisorId: pembimbing.id })
  const p1 = await makeDosen()
  expect((await save(d3, { role: 'penguji_1', dosenId: p1.id, scores: pg(80) })).status).toBe(200)
  // The D2-era pembimbing grades it through the D3 entry too
  const own = await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pembimbing), json: { studentProfileId: d3, exam: 'ujian_laporan', scores: pb(70) } })
  expect(await own.json()).toMatchObject({ role: 'pembimbing', result: 70, done: 2 })
  const m = await magangOf(d2)
  expect((await gradesOf(m.id)).map((g) => [g.role, g.dosenId, lastPart(g)])).toEqual([['pembimbing', null, '70.00'], ['penguji_1', p1.id, '80.00']])
  expect(await db.select().from(magang).where(eq(magang.studentProfileId, d3))).toEqual([])
  const log = firstRow(await nilaiLogs())
  expect([log.entityId, log.after]).toEqual([d3, { exam: 'ujian_laporan', role: 'penguji_1', magangId: m.id, dosenId: p1.id, ...pg(80) }])
  const onD3 = await studentNilaiOf(db, d3)
  expect(onD3.ujianLaporan).toMatchObject({ done: 2, average: null, graders: [{ result: 70 }, { dosen: { id: p1.id }, result: 80 }, { dosen: null, result: null }] })
  expect((await studentNilaiOf(db, d2)).ujianLaporan).toEqual(onD3.ujianLaporan)
  // The D3 grades a magang carried from a D2 that went on (Naik program); the D2 itself is locked
  expect([onD3.ujianLaporanLocked, (await studentNilaiOf(db, d2)).ujianLaporanLocked]).toEqual([null, 'Sudah Naik program. Isi nilai di data programnya yang baru.'])
})

test('the D2 entry after Naik program is locked', async () => {
  const { d2 } = await d2ToD3()
  const res = await save(d2, { role: 'pembimbing', scores: pb(80) })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'NILAI_TERKUNCI', message: 'Sudah Naik program. Isi nilai di data programnya yang baru.' }])
})

test('a magang carried from a Lulus D2 stays locked on its D3: staff and the D2-era pembimbing are refused (Review Focus 5)', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const { d2, d3 } = await d2ToD3({ supervisorId: pembimbing.id, lulus: true })
  const m = await magangOf(d2)
  const was = await gradesOf(m.id)
  expect(was).toHaveLength(3)
  const locked = { code: 'NILAI_TERKUNCI', message: 'Nilai ujian laporan magang ini milik program D2 yang sudah Lulus, jadi tidak diubah lagi.' }
  for (const json of [{ role: 'pembimbing', scores: pb(60) }, { role: 'penguji_1', dosenId: (await makeDosen()).id }]) {
    const staff = await save(d3, json)
    expect([staff.status, (await staff.json()).error]).toEqual([409, locked])
  }
  const dosen = await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pembimbing), json: { studentProfileId: d3, exam: 'ujian_laporan', scores: pb(60) } })
  expect([dosen.status, (await dosen.json()).error]).toEqual([409, locked])
  expect(await gradesOf(m.id)).toEqual(was)
  // Nobody is offered the edit (SAK-36): the dosen's nilai list leaves the exam out, and staff read why it is locked
  const listed = await call(app, 'GET', '/api/me/nilai-students', { cookie: await loginAs(app, pembimbing) })
  expect((await listed.json()).items).toEqual([])
  expect((await studentNilaiOf(db, d3)).ujianLaporanLocked).toBe(locked.message)
})

test('Simpan nilai on a D3 waits while its D2, whose magang it grades, is being made Lulus, and is then refused', async () => {
  const { d2, d3 } = await d2ToD3()
  let pending: Promise<Response> | undefined
  let settled = false
  await ownerDb.transaction(async (tx) => {
    // The entry's row, as Luluskan holds it
    await tx.execute(sql`select 1 from student_profiles where id = ${d2} for no key update`)
    pending = save(d3, { role: 'pembimbing', scores: pb(60) }).finally(() => { settled = true })
    await new Promise((done) => setTimeout(done, 300))
    expect(settled).toBe(false)
    await tx.execute(sql`update status_periods set status = 'lulus' where student_profile_id = ${d2} and status = 'naik_program'`)
  })
  expect(await error(await pending!)).toEqual([409, 'NILAI_TERKUNCI'])
  expect(await gradesOf((await magangOf(d2)).id)).toEqual([])
})

// SAK-97: a new dosen fills the aspects themselves, so naming one in the import would empty the last one's nilai. The
// import refuses that unless the row fills every aspect of the role; Isi nilai warns and keeps doing it
test('the nilai import refuses a new dosen over filled nilai unless the row fills all of that role', async () => {
  const b = await withLaporan('24FBS1002')
  const sari = await makeDosen({ name: 'Ibu Made Sari' })
  const made = await makeDosen({ name: 'Pak Made' })
  expect((await save(b.profileId, { role: 'penguji_1', dosenId: sari.id, scores: pg(70) })).status).toBe(200)
  const refused = 'Penguji 1 ujian laporan magang sekarang Ibu Made Sari dan nilainya sudah diisi. Dosen baru mengisi nilainya sendiri, jadi nilai Ibu Made Sari dikosongkan: '
  for (const cells of [PG(null), [null, null, null, '80', '80', null, null, null]]) {
    for (const dry of [true, false]) {
      const res = await importNilai(await sheetFile([HEAD, ['24FBS1002', 'D1', UL, 'Penguji 1', 'Pak Made', ...cells]]), dry)
      expect(res.status).toBe(422)
      const [e] = (await res.json()).error.details.errors
      expect(e).toMatchObject({ row: 2, column: 'Dosen' })
      expect(e.message.startsWith(refused)).toBe(true)
    }
  }
  const [e] = (await (await importNilai(await sheetFile([HEAD, ['24FBS1002', 'D1', UL, 'Penguji 1', 'Pak Made', ...PG(null)]]))).json()).error.details.errors
  expect(e.message).toBe(`${refused}Pendahuluan, Konsep dan landasan teori, Pembahasan, kesimpulan & saran, Cara presentasi, Penguasaan materi. Isi semua nilai Penguji 1 di baris ini, atau ganti dosennya lewat Isi nilai.`)
  expect((await gradesOf((await magangOf(b.profileId)).id))[0]).toMatchObject({ dosenId: sari.id, scorePendahuluan: '70.00' })
  // Every aspect filled: the new dosen and their nilai go in
  expect(await (await importNilai(await sheetFile([HEAD, ['24FBS1002', 'D1', UL, 'Penguji 1', 'Pak Made', ...PG('85')]]))).json()).toEqual({ imported: 1 })
  expect((await studentNilaiOf(db, b.profileId)).ujianLaporan!.graders[1]).toMatchObject({ dosen: { id: made.id }, scores: pg(85) })
})
