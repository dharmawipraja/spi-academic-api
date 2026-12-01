// Clicking a column header sorts a list on the server: `sort` names the column and `dir` the direction; without `sort` a
// list keeps its own order. Ties fall back to that order, so a page never repeats or drops a row.
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { partners } from '../src/modules/partners/schema.ts'
import { eq } from 'drizzle-orm'
import { call, cookieFor, createUser, makeCohort, makeCourse, makePackage, makePartner, makeStudent, makeTerm } from './helpers.ts'

const app = createApp()
const list = async (cookie: string, path: string) => {
  const res = await call(app, 'GET', path, { cookie })
  expect(res.status, await res.clone().text()).toBe(200)
  return (await res.json()).items as Record<string, unknown>[]
}

test('Kelas sort by code, angkatan, semester and number of students', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ code: 'B-26', intakeYear: 2026, currentSemester: 1 })
  const b = await makeCohort({ code: 'A-25', intakeYear: 2025, currentSemester: 3 })
  await makeStudent({ cohortId: b.id, nim: '25FBS1001', level: 'd3' })
  const names = async (q: string) => (await list(cookie, `/api/cohorts?${q}`)).map((c) => c.name)
  expect(await names('')).toEqual(['B-26', 'A-25'])
  expect(await names('sort=label')).toEqual(['A-25', 'B-26'])
  expect(await names('sort=label&dir=desc')).toEqual(['B-26', 'A-25'])
  expect(await names('sort=angkatan')).toEqual(['A-25', 'B-26'])
  expect(await names('sort=currentSemester&dir=desc')).toEqual(['A-25', 'B-26'])
  expect(await names('sort=studentCount')).toEqual(['B-26', 'A-25'])
  expect(a.id).not.toBe(b.id)
})

test('Kelas sorts by the semester it shows, which its classes set, not the stored one', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ code: 'A-24', intakeYear: 2024, currentSemester: 1 })
  await makeCohort({ code: 'B-25', intakeYear: 2025, currentSemester: 3 })
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await db.insert(classOfferings).values({ termId: term.id, cohortId: a.id, courseId: (await makeCourse('MK5')).id, semester: 5 })
  const rows = async (q: string) => (await list(cookie, `/api/cohorts?${q}`)).map((c) => `${c.name} ${c.currentSemester}`)
  expect(await rows('sort=currentSemester')).toEqual(['B-25 3', 'A-24 5'])
})

test('Mata kuliah, Semester, Pengguna and Mitra sort by their columns', async () => {
  const cookie = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  await makeCourse('MK2', 4)
  await makeCourse('MK1', 2)
  expect((await list(cookie, '/api/courses?sort=sks&dir=desc')).map((c) => c.code)).toEqual(['MK2', 'MK1'])
  expect((await list(cookie, '/api/courses?sort=code')).map((c) => c.code)).toEqual(['MK1', 'MK2'])

  await makeTerm({ academicYear: 2026, kind: 'genap' })
  await makeTerm({ academicYear: 2026, kind: 'ganjil' })
  expect((await list(cookie, '/api/terms?sort=name')).map((t) => t.name)).toEqual(['Ganjil 2026/2027', 'Genap 2026/2027'])
  expect((await list(cookie, '/api/terms?sort=startsOn&dir=desc')).map((t) => t.name)).toEqual(['Genap 2026/2027', 'Ganjil 2026/2027'])

  await createUser({ name: 'Zaki', email: 'a@test.local', isActive: false })
  await createUser({ name: 'Ayu', email: 'z@test.local' })
  // The signed-in admin matches the search too, so only the two made here are compared
  const users = async (q: string) => (await list(admin, `/api/users?search=test.local&${q}`)).map((u) => u.name).filter((n) => n === 'Ayu' || n === 'Zaki')
  expect(await users('sort=email')).toEqual(['Zaki', 'Ayu'])
  expect(await users('sort=name')).toEqual(['Ayu', 'Zaki'])
  expect(await users('sort=isActive')).toEqual(['Ayu', 'Zaki'])

  const hotel = await makePartner('Hotel Bali', 'hotel')
  await makePartner('Ayana Resto', 'restaurant')
  await db.update(partners).set({ endDate: '2028-06-30' }).where(eq(partners.id, hotel.id))
  const mitra = async (q: string) => (await list(cookie, `/api/partners?${q}`)).map((p) => p.name)
  expect(await mitra('')).toEqual(['Ayana Resto', 'Hotel Bali'])
  expect(await mitra('sort=type&dir=desc')).toEqual(['Ayana Resto', 'Hotel Bali'])
  expect(await mitra('sort=endDate&dir=desc')).toEqual(['Hotel Bali', 'Ayana Resto'])
  expect(await mitra('sort=activeMagang')).toEqual(['Ayana Resto', 'Hotel Bali'])
})

test('Log audit sorts by time, user and object; the newest first stays the default', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const budi = await createUser({ name: 'Budi' })
  const ani = await createUser({ name: 'Ani' })
  await recordAudit({ actorId: budi.id, action: 'user.updated', entityType: 'user', entityId: 'b', ip: null })
  await recordAudit({ actorId: ani.id, action: 'user.updated', entityType: 'cohort', entityId: 'a', ip: null })
  const actors = async (q: string) => (await list(cookie, `/api/audit-logs?action=user.updated&${q}`)).map((e) => (e.actor as { name: string }).name)
  expect(await actors('')).toEqual(['Ani', 'Budi'])
  expect(await actors('sort=createdAt')).toEqual(['Budi', 'Ani'])
  expect(await actors('sort=actor')).toEqual(['Ani', 'Budi'])
  expect(await actors('sort=entity&dir=desc')).toEqual(['Budi', 'Ani'])
})

test('Kelas Kuliah sorts by mata kuliah, kelas and number of students', async () => {
  const cookie = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ code: 'A-26', intakeYear: 2026 })
  const b = await makeCohort({ code: 'B-26', intakeYear: 2026 })
  await makeStudent({ cohortId: b.id, nim: '26FBS1001', level: 'd1' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK2')).id, (await makeCourse('MK1')).id] })
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: b.id, semester: 1 }] } })
  const rows = async (q: string) => (await list(cookie, `/api/class-offerings?termId=${term.id}&${q}`)).map((o) => `${(o.cohort as { name: string }).name} ${(o.course as { code: string }).code}`)
  expect(await rows('sort=course&dir=desc')).toEqual(['B-26 MK2', 'B-26 MK1'])
  expect(await rows('sort=kelas')).toEqual(['B-26 MK1', 'B-26 MK2'])
  expect(a.id).not.toBe(b.id)
})

test('an unknown sort key is refused', async () => {
  const res = await call(app, 'GET', '/api/courses?sort=bobot', { cookie: await cookieFor(app) })
  expect(res.status).toBe(422)
})
