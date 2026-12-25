import { desc, eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { priorCourseGrades } from '../src/modules/students/schema.ts'
import { call, cookieFor, jurusanId, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb, sheetFile, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()

test('a package is one per jurusan, level and semester, and saving replaces its courses', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const a = await makeCourse('MK01', 3)
  const b = await makeCourse('MK02', 2)
  const first = await (await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [a.id, b.id] } })).json()
  expect(first).toMatchObject({ level: 'd1', semester: 1, totalSks: 5, jurusan: { code: 'FBS' } })
  const second = await (await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [b.id] } })).json()
  expect(second.id).toBe(first.id)
  expect(second.courses.map((c: { code: string }) => c.code)).toEqual(['MK02'])
  const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'curriculum_package.updated')).orderBy(desc(auditLogs.id)).limit(1)
  expect(row).toMatchObject({ before: { courses: ['MK01', 'MK02'] }, after: { courses: ['MK02'] } })
})

test('a save from an outdated board is refused and changes nothing (SAK-40)', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const x = await makeCourse('MK0X')
  const y = await makeCourse('MK0Y')
  const put = (courseIds: string[], before?: string[]) => call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds, before } })
  // B adds X to the empty semester, as B's board showed it
  expect((await put([x.id], [])).status).toBe(200)
  // A's board still shows it empty: adding Y would drop X
  const stale = await put([y.id], [])
  expect(stale.status).toBe(409)
  expect((await stale.json()).error.code).toBe('KURIKULUM_BERUBAH')
  const now = await (await put([x.id], [x.id])).json()
  expect(now.courses.map((c: { code: string }) => c.code)).toEqual(['MK0X'])
  // In any order, and left out (an import, an older page): no check
  expect((await put([y.id, x.id], [x.id])).status).toBe(200)
  expect((await put([x.id], [x.id, y.id].reverse())).status).toBe(200)
  expect((await put([y.id])).status).toBe(200)
})

test('two boards saving the same empty semester at once: one is refused (SAK-40)', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const [x, y] = [await makeCourse('MK0X'), await makeCourse('MK0Y')]
  const put = (id: string) => call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [id], before: [] } })
  const res = await Promise.all([put(x.id), put(y.id)])
  expect(res.map((r) => r.status).sort()).toEqual([200, 409])
})

test('the semester must fit the level, and a course in a package cannot be deleted', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const a = await makeCourse('MK01')
  expect((await (await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/3`, { cookie, json: { courseIds: [a.id] } })).json()).error.code).toBe('SEMESTER_OUT_OF_RANGE')
  expect((await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d3/5`, { cookie, json: { courseIds: [a.id] } })).status).toBe(200)
  const inUse = (await (await call(app, 'DELETE', `/api/courses/${a.id}`, { cookie })).json()).error
  expect(inUse).toEqual({ code: 'COURSE_IN_USE', message: 'Mata kuliah ini masih dipakai di kurikulum, jadi tidak bisa dihapus.' })
})

// SAK-100: Hapus names what holds the mata kuliah, a nilai sebelum sistem or a cancelled kelas kuliah among them
test('Hapus mata kuliah names what still holds it', async () => {
  const cookie = await cookieFor(app)
  const del = async (id: string) => (await (await call(app, 'DELETE', `/api/courses/${id}`, { cookie })).json()).error?.message
  const prior = await makeCourse('MK02')
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  await db.insert(priorCourseGrades).values({ studentProfileId: s.profileId, courseId: prior.id, semester: 1, sks: 2, score: '80' })
  expect(await del(prior.id)).toBe('Mata kuliah ini masih dipakai di nilai sebelum sistem, jadi tidak bisa dihapus.')
  const cancelled = await makeCourse('MK03')
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, label: 'A' })
  await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: cancelled.id, semester: 1, cancelledAt: new Date() })
  expect(await del(cancelled.id)).toBe('Mata kuliah ini masih dipakai di kelas kuliah yang dibatalkan, jadi tidak bisa dihapus.')
})

test('the curriculum import adds courses to packages, all or nothing', async () => {
  const cookie = await cookieFor(app)
  await makeCourse('MK01')
  await makeCourse('MK02')
  const head = ['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah']
  const bad = await sheetFile([head,
    ['FBS', 'D1', 1, 'MK01'], ['XYZ', 'D1', 1, 'MK01'], ['FBS', 'D4', 1, 'MK01'],
    ['fbs', 'd1', 1, 'mk01'], ['FBS', 'D1', 3, 'MK02'], ['FBS', 'D1', 1, 'MK99'],
  ])
  expect((await (await upload(app, '/api/curriculum-packages/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Jurusan', message: 'Jurusan XYZ tidak ditemukan' },
    { row: 4, column: 'Program', message: 'Program harus D1, D2 atau D3' },
    { row: 5, column: 'Kode Mata Kuliah', message: 'MK01 sudah ada di paket ini' },
    { row: 6, column: 'Semester', message: 'Semester melebihi jumlah semester program' },
    { row: 7, column: 'Kode Mata Kuliah', message: 'Mata kuliah MK99 tidak ditemukan' },
  ])
  expect(await db.select().from(curriculumPackages)).toEqual([])
  const good = await sheetFile([head, ['FBS', 'D1', 1, 'MK01'], ['FBS', 'D3', 5, 'MK02']])
  expect(await (await upload(app, '/api/curriculum-packages/import', { cookie, file: good })).json()).toEqual({ imported: 2 })
  // One audit row for the import, with its count; the refused upload wrote none
  expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'curriculum_package.imported'))).map((a) => a.after)).toEqual([{ count: 2 }])
})

test('Pimpinan can read packages but not change them', async () => {
  const cookie = await cookieFor(app, 'pimpinan')
  expect((await call(app, 'GET', '/api/curriculum-packages', { cookie })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/curriculum-packages/${await jurusanId('FBS')}/d1/1`, { cookie, json: { courseIds: [] } })).status).toBe(403)
})

test('an import puts several courses into one new package', async () => {
  const cookie = await cookieFor(app)
  await makeCourse('MK01', 3)
  await makeCourse('MK02', 2)
  const file = await sheetFile([['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah'], ['FBS', 'D1', 1, 'MK01'], ['FBS', 'D1', 1, 'MK02']])
  expect((await upload(app, '/api/curriculum-packages/import', { cookie, file })).status).toBe(200)
  const { items } = await (await call(app, 'GET', '/api/curriculum-packages', { cookie })).json()
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ totalSks: 5, courses: [{ code: 'MK01' }, { code: 'MK02' }] })
})

test('a package save rejects duplicate and unknown courses', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const a = await makeCourse('MK01')
  expect((await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [a.id, a.id] } })).status).toBe(422)
  const res = await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [crypto.randomUUID()] } })
  expect(res.status).toBe(404)
  expect((await res.json()).error.code).toBe('COURSE_NOT_FOUND')
})

test('two identical imports at once never produce a 500', async () => {
  const cookie = await cookieFor(app)
  await makeCourse('MK01')
  await makeCourse('MK02')
  const file = await sheetFile([['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah'], ['FBS', 'D1', 1, 'MK01'], ['FBS', 'D1', 1, 'MK02']])
  const res = await Promise.all([upload(app, '/api/curriculum-packages/import', { cookie, file }), upload(app, '/api/curriculum-packages/import', { cookie, file })])
  const statuses = res.map((r) => r.status)
  expect(statuses.filter((s) => s === 200)).toHaveLength(1)
  expect(statuses.every((s) => [200, 409, 422].includes(s))).toBe(true)
  const { items } = await (await call(app, 'GET', '/api/curriculum-packages', { cookie })).json()
  expect(items).toHaveLength(1)
  expect(items[0].courses.map((c: { code: string }) => c.code)).toEqual(['MK01', 'MK02'])
})

test('a package saved with no courses is no longer listed or counted, and no longer holds its jurusan', async () => {
  const cookie = await cookieFor(app)
  const hk = await jurusanId('HK')
  const a = await makeCourse('MK01', 3)
  const put = (courseIds: string[]) => call(app, 'PUT', `/api/curriculum-packages/${hk}/d1/1`, { cookie, json: { courseIds } })
  expect((await put([a.id])).status).toBe(200)
  // One with mata kuliah does hold it
  const held = await call(app, 'DELETE', `/api/jurusan/${hk}`, { cookie })
  expect([held.status, (await held.json()).error.code]).toEqual([409, 'JURUSAN_IN_USE'])
  const emptied = await put([])
  expect(emptied.status).toBe(200)
  expect((await emptied.json()).courses).toEqual([])
  expect(await (await call(app, 'GET', '/api/curriculum-packages', { cookie })).json()).toMatchObject({ items: [], total: 0 })
  expect((await call(app, 'DELETE', `/api/jurusan/${hk}`, { cookie })).status).toBe(204)
  expect(await db.select().from(curriculumPackages)).toEqual([])
})

// Another save emptying the package while this one waits on its row: this one's courses still land
test('a save or import that waits on a package another save is emptying still puts its courses in it, never a 500', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const a = await makeCourse('MK01')
  const other = await makeCourse('MK02')
  const file = await sheetFile([['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah'], ['FBS', 'D1', 1, 'MK01']])
  const send = [
    () => call(app, 'PUT', `/api/curriculum-packages/${fbs}/d1/1`, { cookie, json: { courseIds: [a.id] } }),
    () => upload(app, '/api/curriculum-packages/import', { cookie, file }),
  ]
  for (const request of send) {
    await makePackage({ level: 'd1', semester: 1, courseIds: [other.id] })
    let pending: Promise<Response> | undefined
    await ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select id from curriculum_packages for update`)
      pending = request()
      await new Promise((done) => setTimeout(done, 300))
      await tx.execute(sql`delete from curriculum_package_courses`)
    })
    const res = await pending!
    expect(res.status, await res.clone().text()).toBe(200)
    const { items } = await (await call(app, 'GET', '/api/curriculum-packages', { cookie })).json()
    expect(items.map((p: { courses: { code: string }[] }) => p.courses.map((c) => c.code))).toEqual([['MK01']])
    await db.delete(curriculumPackages)
  }
})

test('a magang or tugas akhir semester takes no mata kuliah, on the board or in the import', async () => {  // SPI, 2026-12-01
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const a = await makeCourse('MK01')
  for (const [level, s] of [['d1', 2], ['d2', 3], ['d2', 4], ['d3', 3], ['d3', 4], ['d3', 6]] as const) {
    const res = await call(app, 'PUT', `/api/curriculum-packages/${fbs}/${level}/${s}`, { cookie, json: { courseIds: [a.id] } })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SEMESTER_TANPA_KULIAH')
  }
  expect((await (await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d2/3`, { cookie, json: { courseIds: [a.id] } })).json()).error.message).toBe('Semester 3 D2 adalah semester magang, jadi tidak ada mata kuliah.')
  // Emptying one stays allowed
  expect((await call(app, 'PUT', `/api/curriculum-packages/${fbs}/d3/6`, { cookie, json: { courseIds: [] } })).status).toBe(200)
  const sheet = await sheetFile([['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah'], ['FBS', 'D2', 3, 'MK01'], ['FBS', 'D3', 6, 'MK01'], ['FBS', 'D3', 5, 'MK01']])
  expect((await (await upload(app, '/api/curriculum-packages/import', { cookie, file: sheet })).json()).error.details.errors).toEqual([
    { row: 2, column: 'Semester', message: 'Semester 3 D2 adalah semester magang, jadi tidak ada mata kuliah.' },
    { row: 3, column: 'Semester', message: 'Semester 6 D3 adalah semester tugas akhir, jadi tidak ada mata kuliah.' },
  ])
  expect(await db.select().from(curriculumPackageCourses)).toEqual([])
})

test('the package list filters by jurusan and program, orders by jurusan, program and semester, and pages', async () => {
  const cookie = await cookieFor(app)
  const [fbs, hk] = [await jurusanId('FBS'), await jurusanId('HK')]
  const c = await makeCourse('MK01')
  for (const [j, path] of [[hk, 'd2/1'], [fbs, 'd3/1'], [fbs, 'd2/2'], [fbs, 'd2/1']] as const) {
    expect((await call(app, 'PUT', `/api/curriculum-packages/${j}/${path}`, { cookie, json: { courseIds: [c.id] } })).status).toBe(200)
  }
  const list = async (q = '') => (await (await call(app, 'GET', `/api/curriculum-packages?${q}`, { cookie })).json()) as { items: { jurusan: { code: string }; level: string; semester: number }[]; total: number }
  const keys = async (q?: string) => (await list(q)).items.map((p) => `${p.jurusan.code} ${p.level} ${p.semester}`)
  expect(await keys()).toEqual(['FBS d2 1', 'FBS d2 2', 'FBS d3 1', 'HK d2 1'])
  expect(await keys(`jurusanId=${fbs}`)).toEqual(['FBS d2 1', 'FBS d2 2', 'FBS d3 1'])
  expect(await keys(`jurusanId=${fbs}&level=d2`)).toEqual(['FBS d2 1', 'FBS d2 2'])
  expect(await keys('level=d3')).toEqual(['FBS d3 1'])
  expect(await list('pageSize=2&page=2')).toMatchObject({ total: 4, items: [{ level: 'd3' }, { jurusan: { code: 'HK' } }] })
  expect((await call(app, 'GET', '/api/curriculum-packages?level=d4', { cookie })).status).toBe(422)
})

// SAK-39: who sits in a class is read from the kurikulum as it is now, so taking a mata kuliah out of a semester while its
// class runs would drop it for a student who comes back from Cuti or joins the kelas. The board promises changes only reach
// classes made after, so the removal waits for Tutup semester.
test('a mata kuliah with a class in a semester not yet closed stays in its kurikulum semester', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const [a, c] = [await makeCourse('MK01'), await makeCourse('MK03')]
  await makePackage({ jurusan: 'FBS', level: 'd2', semester: 1, courseIds: [a.id, c.id] })
  const put = (level: string, courseIds: string[]) => call(app, 'PUT', `/api/curriculum-packages/${fbs}/${level}/1`, { cookie, json: { courseIds } })
  // A D1 kelas with a D2 student in it: the D2 kurikulum decides whether they sit in MK03
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  await makeStudent({ nim: '26FBS4001', cohortId: kelas.id, level: 'd2' })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: c.id, semester: 1 }).returning())
  const res = await put('d2', [a.id])
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'KURIKULUM_DIPAKAI',
    message: 'MK03 masih punya kelas kuliah semester 1 di semester yang belum ditutup (kelas FBS1-26A). Keluarkan dari kurikulum setelah Tutup semester.' }])
  // Adding stays open, and a package with no such student can drop it
  expect((await put('d2', [a.id, c.id, (await makeCourse('MK04')).id])).status).toBe(200)
  await makePackage({ jurusan: 'FBS', level: 'd3', semester: 1, courseIds: [c.id] })
  expect((await put('d3', [])).status).toBe(200)
  // Once the class is cancelled, or its semester closed, it can go
  await db.update(classOfferings).set({ cancelledAt: new Date() }).where(eq(classOfferings.id, o.id))
  expect((await put('d2', [a.id])).status).toBe(200)
})

// SAK-78: a kelas has no program of its own (it used to carry a level column, D3 by default). Only a kelas with
// a current member of the program blocks a removal from that program's kurikulum.
test('a kelas with no student of the program does not keep a mata kuliah in that program kurikulum, whatever program it was made for', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  const k = await makeCourse('MK101')
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [k.id] })
  await makePackage({ jurusan: 'FBS', level: 'd3', semester: 1, courseIds: [k.id] })
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd3', intakeYear: 2026, code: 'FBS1-26A' })
  await makeStudent({ nim: '26FBS1001', cohortId: kelas.id, level: 'd1' })
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: k.id, semester: 1 })
  const put = (level: string) => call(app, 'PUT', `/api/curriculum-packages/${fbs}/${level}/1`, { cookie, json: { courseIds: [] } })
  expect((await put('d3')).status).toBe(200)
  // Its D1 student still holds it in the D1 kurikulum
  expect((await (await put('d1')).json()).error.code).toBe('KURIKULUM_DIPAKAI')
})
