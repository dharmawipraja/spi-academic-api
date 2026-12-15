import { and, eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { curriculumPackageCourses } from '../src/modules/curriculum/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { classOfferings, enrollments, offeringLecturers } from '../src/modules/offerings/schema.ts'
import { employeeCourses } from '../src/modules/employees/schema.ts'
import { checkData } from '../src/db/invariants.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm, ownerDb, setStatus, switchOffTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// The owner's 2026-11-20 rules for kurikulum and perkuliahan (audit-perkuliahan-2026-11-20.md)
const app = createApp()

async function setup() {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const pkg = await makePackage({ semester: 1, courseIds: [mk.id] })
  const cookie = await cookieFor(app)
  const gen = () => call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  return { term, kelas, mk, cookie, gen, pkg }
}
const code = async (res: Response) => [res.status, (await res.json()).error?.code]

test('a dosen who teaches a class of a term that is not over can\'t be switched off or lose the role until replaced', async () => {
  const { cookie, gen, kelas } = await setup()
  await makeStudent({ cohortId: kelas.id, nim: '26FBS3009' })
  expect((await gen()).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  const dosen = await makeDosen({ name: 'Bu Sari' })
  await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [dosen.id] } })
  const admin = await cookieFor(app, 'admin_sistem')
  const off = await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } })
  expect(off.status).toBe(409)
  const body = (await off.json()).error
  expect(body).toMatchObject({
    code: 'STILL_TEACHING',
    message: 'Minta Staf Akademik mengganti dosen pengampu 1 kelas kuliah ini dulu: MK101 Mata Kuliah MK101 (FBS2-26A).',
    details: { classes: ['MK101 Mata Kuliah MK101 (FBS2-26A)'] },
  })
  expect(await code(await call(app, 'PUT', `/api/users/${dosen.id}/roles`, { cookie: admin, json: { roles: ['pimpinan'] } }))).toEqual([409, 'STILL_TEACHING'])
  // Replaced on the class: now it goes through
  await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [] } })
  expect((await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
})

test('Staf Akademik switching off a dosen who still teaches is told to replace them first', async () => {
  const { cookie, gen, kelas } = await setup()
  await makeStudent({ cohortId: kelas.id, nim: '26FBS3009' })
  await gen()
  const o = firstRow(await db.select().from(classOfferings))
  const dosen = await makeDosen({ name: 'Bu Sari' })
  await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [dosen.id] } })
  const off = await call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie, json: { isActive: false } })
  expect(off.status).toBe(409)
  expect((await off.json()).error).toMatchObject({
    code: 'STILL_TEACHING',
    message: 'Ganti dulu dosen pengampu 1 kelas kuliah ini: MK101 Mata Kuliah MK101 (FBS2-26A).',
    details: { classes: ['MK101 Mata Kuliah MK101 (FBS2-26A)'] },
  })
  const admin = await cookieFor(app, 'admin_sistem')
  expect((await (await call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie: admin, json: { isActive: false } })).json()).error.message).toMatch(/^Minta Staf Akademik/)
  // Someone who is Staf Akademik as well as Admin Sistem replaces the dosen themselves
  const both = await loginAs(app, await createUser({ roles: ['staf_akademik', 'admin_sistem'] }))
  expect((await (await call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie: both, json: { isActive: false } })).json()).error.message).toMatch(/^Ganti dulu dosen pengampu/)
})

test('a class keeps the SKS it was made with; semester ke-N follows the classes and is locked once there are some', async () => {
  const { kelas, mk, cookie, gen } = await setup()
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  expect((await gen()).status).toBe(200)
  await db.update(courses).set({ sks: 4 }).where(eq(courses.id, mk.id))
  const o = firstRow(await db.select().from(classOfferings))
  expect(o.sks).toBe(3)
  expect((await (await call(app, 'GET', `/api/class-offerings/${o.id}`, { cookie })).json()).course.sks).toBe(3)
  expect((await (await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie })).json()).classes).toHaveLength(1)
  const list = (await (await call(app, 'GET', '/api/cohorts?pageSize=100', { cookie })).json()).items
  expect(list.find((c: { id: string }) => c.id === kelas.id)).toMatchObject({ currentSemester: 1, hasClasses: true, studentCount: 1, inHouseCount: 1 })
  expect(await code(await call(app, 'PATCH', `/api/cohorts/${kelas.id}`, { cookie, json: { currentSemester: 2 } }))).toEqual([409, 'COHORT_HAS_CLASSES'])
  expect((await call(app, 'PATCH', `/api/cohorts/${kelas.id}`, { cookie, json: { label: 'C' } })).status).toBe(200)
})

test('the class list counts students who left mid-term apart from those still in it', async () => {
  const { term, kelas, cookie, gen } = await setup()
  await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  const leaving = await makeStudent({ cohortId: kelas.id, nim: '26FBS3002' })
  expect((await gen()).status).toBe(200)
  await setStatus(leaving.profileId, 'cuti', 'Sakit')
  const list = (await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}`, { cookie })).json()).items
  expect(list[0]).toMatchObject({ studentCount: 1, leftCount: 1 })
})

test('a status change audits the classes it marks or brings back, under who made it', async () => {
  const { kelas, cookie, gen } = await setup()
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  expect((await gen()).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  for (const json of [{ status: 'cuti', statusReason: 'Sakit' }, { status: 'in_house' }]) {
    expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json })).status).toBe(200)
  }
  const rows = [...(await ownerDb.execute(sql`select actor_id, after from audit_logs where action = 'student.classes_followed' and entity_id = ${s.profileId} order by id`))] as { actor_id: string | null; after: object }[]
  expect(rows.map((r) => r.after)).toEqual([
    { from: 'in_house', to: 'cuti', classesLeft: [o.id], classesJoined: [] },
    { from: 'cuti', to: 'in_house', classesLeft: [], classesJoined: [o.id] },
  ])
  expect(rows.every((r) => r.actor_id !== null)).toBe(true)
})

test('activating a term brings the class lists in step with changes made while none was active', async () => {
  const { term, kelas, cookie, gen } = await setup()
  const leaving = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  expect((await gen()).status).toBe(200)
  await switchOffTerm(term.id)
  // With no active term, a status change and a new member wait
  await setStatus(leaving.profileId, 'cuti', 'Sakit')
  const joining = await makeStudent({ cohortId: kelas.id, nim: '26FBS3002' })
  expect((await call(app, 'POST', `/api/terms/${term.id}/activate`, { cookie })).status).toBe(200)
  const rows = await db.select({ who: enrollments.studentProfileId, left: enrollments.leftReason }).from(enrollments)
  expect(rows.find((r) => r.who === leaving.profileId)?.left).toBe('status')
  expect(rows.find((r) => r.who === joining.profileId)?.left).toBeNull()
  const log = firstRow([...(await ownerDb.execute(sql`select after from audit_logs where action = 'term.activated' order by id desc limit 1`))] as { after: object }[])
  expect(log.after).toMatchObject({ classesLeft: 1, classesJoined: 1 })
})

test('two staff at once: Buat kelas kuliah while a Cuti student comes back, and a dosen switched off while being put on a class', async () => {
  const { kelas, cookie, gen } = await setup()
  const back = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001', status: 'cuti' })
  // On magang: gives the kelas its classes (Cuti members don't, SPI 2026-11-27)
  await setStatus((await makeStudent({ cohortId: kelas.id, nim: '26FBS3002' })).profileId, 'training')
  const [run, ret] = await Promise.all([gen(), call(app, 'PATCH', `/api/students/${back.profileId}`, { cookie: await cookieFor(app), json: { status: 'in_house' } })])
  expect([run.status, ret.status]).toEqual([200, 200])
  expect(await db.select().from(enrollments).where(and(eq(enrollments.studentProfileId, back.profileId), sql`${enrollments.leftAt} is null`))).toHaveLength(1)

  const o = firstRow(await db.select().from(classOfferings))
  const dosen = await makeDosen({ name: 'Pak Andi' })
  const admin = await cookieFor(app, 'admin_sistem')
  const [assign, off] = await Promise.all([
    call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [dosen.id] } }),
    call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } }),
  ])
  // One wins: never an inactive dosen left on a class of a term that isn't over
  expect([assign.status, off.status].sort()).toEqual(assign.status === 200 ? [200, 409] : [200, 400])
  const stuck = [...(await ownerDb.execute(sql`select 1 from offering_lecturers l join users u on u.id = l.user_id where not u.is_active`))]
  expect(stuck).toEqual([])
})

// Aktifkan locks every term and rewrites class rows, so it is raced against what else moves rows: N rounds each
test('Aktifkan semester at the same moment as a status change or a kelas move leaves every class rule holding', { timeout: 120_000 }, async () => {
  const N = Number(process.env.RACE_N ?? 4)
  const cookie = await cookieFor(app)
  const other = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  await makePackage({ semester: 1, courseIds: [mk.id] })
  for (let i = 0; i < N; i++) {
    // Tutup the term of the round before: Mulai refuses while it runs
    if (i) await ownerDb.execute(sql`update terms set closed_at = now() where is_active`)
    const term = await makeTerm({ academicYear: 2030 + i, kind: 'ganjil' })
    const a = await makeCohort({ intakeYear: 2026, label: `A${i}` })
    const b = await makeCohort({ intakeYear: 2026, label: `B${i}` })
    const s = await makeStudent({ cohortId: a.id, nim: `26FBS8${String(i).padStart(3, '0')}` })
    // Classes made ahead for both kelas; the term becomes active while the student changes
    for (const k of [a, b]) await db.insert(classOfferings).values({ termId: term.id, cohortId: k.id, courseId: mk.id, semester: 1 })
    const change = i % 2 ? { cohortId: b.id } : { status: 'cuti', statusReason: 'Sakit' }
    const [act, ch] = await Promise.all([
      call(app, 'POST', `/api/terms/${term.id}/activate`, { cookie }),
      call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: other, json: change }),
    ])
    expect([act.status, ch.status], await ch.clone().text()).toEqual([200, 200])
    expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name), `round ${i}: ${JSON.stringify(change)}`).toEqual([])
  }
})

// Isi dosen otomatis (Siapkan semester)
async function klass(termId: string, courseId: string, label: string, opts: { dosen?: string[]; cancelled?: boolean } = {}) {
  const k = await makeCohort({ intakeYear: 2026, label })
  const o = firstRow(await db.insert(classOfferings).values({ termId, cohortId: k.id, courseId, semester: 1, cancelledAt: opts.cancelled ? new Date() : null }).returning({ id: classOfferings.id }))
  if (opts.dosen?.length) await db.insert(offeringLecturers).values(opts.dosen.map((userId) => ({ offeringId: o.id, userId })))
  return o.id
}
// The dosen's own mata kuliah list (Database Dosen), which Isi dosen otomatis reads
const onList = (courseId: string, ...userIds: string[]) => db.insert(employeeCourses).values(userIds.map((userId) => ({ userId, courseId })))
const lecturersOf = async (id: string) => (await db.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, id))).map((r) => r.userId)

test('Isi dosen otomatis copies the latest earlier class of the same course and leaves filled ones alone', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const sari = await makeDosen({ name: 'Bu Sari' })
  const andi = await makeDosen({ name: 'Pak Andi' })
  await onList(mk.id, sari.id, andi.id)
  const t25 = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  const t26 = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const t27 = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await klass(t25.id, mk.id, 'A', { dosen: [sari.id] })
  await klass(t26.id, mk.id, 'B', { dosen: [andi.id] })
  const c = await klass(t27.id, mk.id, 'C')
  const d = await klass(t27.id, mk.id, 'D', { dosen: [sari.id] })
  const res = await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: t27.id } })
  expect([res.status, await res.json()]).toEqual([200, { filled: 1, notFound: 0, several: 0 }])
  expect(await lecturersOf(c)).toEqual([andi.id])
  expect(await lecturersOf(d)).toEqual([sari.id])
  const log = firstRow([...(await ownerDb.execute(sql`select after from audit_logs where action = 'class_offering.lecturers_filled'`))])
  expect(log.after).toEqual({ termId: t27.id, filled: [{ offeringId: c, userIds: [andi.id] }] })
})

test('it skips switched-off dosen, cancelled classes and courses never taught', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const mk2 = await makeCourse('MK102', 3)
  const sari = await makeDosen({ name: 'Bu Sari' })
  const old = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await onList(mk.id, sari.id)
  await onList(mk2.id, sari.id)
  await klass(old.id, mk.id, 'A', { dosen: [sari.id] })
  await ownerDb.execute(sql`update users set is_active = false where id = ${sari.id}`)
  const off = await klass(now.id, mk.id, 'B')
  const cancelled = await klass(now.id, mk.id, 'C', { cancelled: true })
  const never = await klass(now.id, mk2.id, 'D')
  const res = await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })
  expect([res.status, await res.json()]).toEqual([200, { filled: 0, notFound: 2, several: 0 }])
  for (const id of [off, cancelled, never]) expect(await lecturersOf(id)).toEqual([])
})

test('it refuses a closed term', async () => {
  const cookie = await cookieFor(app)
  const closed = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  expect(await code(await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: closed.id } }))).toEqual([409, 'TERM_CLOSED'])
  expect(await code(await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: crypto.randomUUID() } }))).toEqual([404, 'TERM_NOT_FOUND'])
})

test('fill-lecturers at the same moment as switching the copied dosen off never leaves an inactive dosen on a class', { timeout: 120_000 }, async () => {
  const N = Number(process.env.RACE_N ?? 4)
  const cookie = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  const mk = await makeCourse('MK101', 3)
  for (let i = 0; i < N; i++) {
    const dosen = await makeDosen({ name: `Pak Race ${i}` })
    await onList(mk.id, dosen.id)
    const old = await makeTerm({ academicYear: 2000 + 2 * i, kind: 'ganjil', closed: true })
    const now = await makeTerm({ academicYear: 2001 + 2 * i, kind: 'ganjil' })
    await klass(old.id, mk.id, `O${i}`, { dosen: [dosen.id] })
    await klass(now.id, mk.id, `N${i}`)
    const [fill, off] = await Promise.all([
      call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } }),
      call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } }),
    ])
    expect(fill.status).toBe(200)
    expect([200, 409]).toContain(off.status)
    const stuck = [...(await ownerDb.execute(sql`select 1 from offering_lecturers l join users u on u.id = l.user_id join class_offerings o on o.id = l.offering_id where not u.is_active and o.term_id = ${now.id}`))]
    expect(stuck, `round ${i}`).toEqual([])
  }
})

test('fill-lecturers picks the later-created class of the latest earlier term, and the highest id when created at the same moment', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const [a, b, c] = await Promise.all([makeDosen({ name: 'Dosen A' }), makeDosen({ name: 'Dosen B' }), makeDosen({ name: 'Dosen C' })])
  await onList(mk.id, a.id, b.id, c.id)
  const old = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  const prev = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await klass(old.id, mk.id, 'O', { dosen: [a.id] })
  // Different createdAt: the later one wins whatever its id
  const first = await klass(prev.id, mk.id, 'P1', { dosen: [b.id] })
  const second = await klass(prev.id, mk.id, 'P2', { dosen: [c.id] })
  await ownerDb.execute(sql`update class_offerings set created_at = '2026-01-01' where id = ${first}`)
  await ownerDb.execute(sql`update class_offerings set created_at = '2026-01-02' where id = ${second}`)
  const target = await klass(now.id, mk.id, 'T')
  expect((await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })).status).toBe(200)
  expect(await lecturersOf(target)).toEqual([c.id])

  // Same createdAt: the highest id wins, every time
  await db.delete(offeringLecturers).where(eq(offeringLecturers.offeringId, target))
  await ownerDb.execute(sql`update class_offerings set created_at = '2026-01-01' where id in (${first}, ${second})`)
  const winner = first > second ? b.id : c.id
  expect((await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })).status).toBe(200)
  expect(await lecturersOf(target)).toEqual([winner])
})

test('fill-lecturers leaves a class empty when the latest teacher is active but no longer has the dosen role', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const sari = await makeDosen({ name: 'Bu Sari' })
  const old = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await onList(mk.id, sari.id)
  await klass(old.id, mk.id, 'A', { dosen: [sari.id] })
  await ownerDb.execute(sql`delete from user_roles where user_id = ${sari.id}`)
  const target = await klass(now.id, mk.id, 'B')
  const res = await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })
  expect([res.status, await res.json()]).toEqual([200, { filled: 0, notFound: 1, several: 0 }])
  expect(await lecturersOf(target)).toEqual([])
})

test('fill-lecturers copies last semester\'s dosen only while the mata kuliah is on their list, else the one dosen whose list has it', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const sari = await makeDosen({ name: 'Bu Sari' })
  const andi = await makeDosen({ name: 'Pak Andi' })
  const old = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await klass(old.id, mk.id, 'A', { dosen: [sari.id] })
  await onList(mk.id, andi.id)
  const target = await klass(now.id, mk.id, 'B')
  const res = await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })
  expect([res.status, await res.json()]).toEqual([200, { filled: 1, notFound: 0, several: 0 }])
  expect(await lecturersOf(target)).toEqual([andi.id])
})

test('a first semester is filled from the lists: one listed dosen fills it, several or none leave it empty, inactive ones don\'t count', async () => {
  const cookie = await cookieFor(app)
  const [one, two, none, offOnly] = await Promise.all([makeCourse('MK101', 3), makeCourse('MK102', 3), makeCourse('MK103', 3), makeCourse('MK104', 3)])
  const [sari, andi, gone] = await Promise.all([makeDosen({ name: 'Bu Sari' }), makeDosen({ name: 'Pak Andi' }), makeDosen({ name: 'Pak Gone' })])
  await onList(one.id, sari.id, gone.id)
  await onList(two.id, sari.id, andi.id)
  await onList(offOnly.id, gone.id)
  await ownerDb.execute(sql`update users set is_active = false where id = ${gone.id}`)
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const [a, b, c, d] = await Promise.all([klass(now.id, one.id, 'K0'), klass(now.id, two.id, 'K1'), klass(now.id, none.id, 'K2'), klass(now.id, offOnly.id, 'K3')])
  const res = await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: now.id } })
  expect([res.status, await res.json()]).toEqual([200, { filled: 1, notFound: 2, several: 1 }])
  expect(await lecturersOf(a)).toEqual([sari.id])
  for (const id of [b, c, d]) expect(await lecturersOf(id)).toEqual([])
})

test('the dosen picker lists dosen who have the mata kuliah on their list first, marked', async () => {
  const cookie = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  const [, zaki] = await Promise.all([makeDosen({ name: 'Ayu' }), makeDosen({ name: 'Zaki' })])
  await onList(mk.id, zaki.id)
  const pick = async (q: string) => (await (await call(app, 'GET', `/api/lecturers${q}`, { cookie })).json()).items.map((l: { name: string; teaches: boolean }) => [l.name, l.teaches])
  expect(await pick(`?courseId=${mk.id}`)).toEqual([['Zaki', true], ['Ayu', false]])
  expect(await pick('')).toEqual([['Ayu', false], ['Zaki', false]])
})

test('Pulihkan drops a dosen switched off while the class was cancelled, and says who', async () => {
  const cookie = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  const mk = await makeCourse('MK101', 3)
  const [sari, andi] = await Promise.all([makeDosen({ name: 'Bu Sari' }), makeDosen({ name: 'Pak Andi' })])
  const now = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const id = await klass(now.id, mk.id, 'A', { dosen: [sari.id, andi.id] })
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  // Allowed: a cancelled class doesn't count as teaching
  expect((await call(app, 'PATCH', `/api/users/${sari.id}`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
  const res = await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.lecturers.map((l: { name: string }) => l.name)).toEqual(['Pak Andi'])
  expect(body.droppedLecturers).toEqual(['Bu Sari'])
  expect(await lecturersOf(id)).toEqual([andi.id])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
  const log = firstRow([...(await ownerDb.execute(sql`select after from audit_logs where action = 'class_offering.restored'`))])
  expect(log.after).toEqual({ studentsBack: 0, lecturersDropped: [sari.id] })
})

test('closed active term is frozen for status changes', async () => {
  const { term, kelas, cookie, gen, pkg } = await setup()
  const later = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const other = await makeCohort({ intakeYear: 2026, label: 'B' })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  expect((await gen()).status).toBe(200)
  // The next term's classes are made ahead for both kelas, and the student sits in the first
  const o = firstRow(await db.select().from(classOfferings))
  const ahead = await db.insert(classOfferings).values([kelas.id, other.id].map((cohortId) => ({ termId: later.id, cohortId, courseId: o.courseId, semester: 1 }))).returning()
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: ahead.find((a) => a.cohortId === kelas.id)!.id, source: 'kelas' })
  // A course the kelas has no class for yet: staff are told to run Buat kelas kuliah again, until the term is closed
  const extra = await makeCourse('MK102', 2)
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: extra.id })
  const missing = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).json()).missingClasses
  expect(await missing()).toBe(1)
  expect((await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie })).status).toBe(200)
  expect(await missing()).toBe(0)
  const rows = async () => (await db.select({ termId: enrollments.termId, left: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId))).sort((x, y) => (x.termId === term.id ? -1 : y.termId === term.id ? 1 : 0))
  await setStatus(s.profileId, 'cuti', 'Sakit')
  // Active term's row untouched; the later term's row is deleted as before
  expect(await rows()).toEqual([{ termId: term.id, left: null }])
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'in_house' } })).status).toBe(200)
  expect(await rows()).toEqual([{ termId: term.id, left: null }, { termId: later.id, left: null }])
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: other.id } })).status).toBe(200)
  expect(await rows()).toEqual([{ termId: term.id, left: null }, { termId: later.id, left: null }])
  // Cuti again while closed; a later-term row slipped in meanwhile is marked by Mulai's catch-up, the closed term's row stays as it was
  await setStatus(s.profileId, 'cuti', 'Sakit')
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: ahead.find((a) => a.cohortId === other.id)!.id, source: 'kelas' })
  expect((await call(app, 'POST', `/api/terms/${later.id}/activate`, { cookie })).status).toBe(200)
  expect(await rows()).toEqual([{ termId: term.id, left: null }, { termId: later.id, left: 'status' }])
})

test('a cancelled class\'s dosen and jadwal can\'t be changed until it is restored', async () => {
  const { cookie, gen, kelas } = await setup()
  await makeStudent({ cohortId: kelas.id, nim: '26FBS3009' })
  expect((await gen()).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const lecturers = await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [dosen.id] } })
  const slots = await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [{ day: 2, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })
  expect([await code(lecturers), await code(slots)]).toEqual([[409, 'CLASS_CANCELLED'], [409, 'CLASS_CANCELLED']])
  expect(await db.select().from(offeringLecturers)).toEqual([])
})

test('a jadwal or dosen save started from a list someone else changed since is refused (STALE_CLASS); order doesn\'t matter, and no before skips the check', async () => {
  const { cookie, gen, kelas } = await setup()
  await makeStudent({ cohortId: kelas.id, nim: '26FBS3009' })
  expect((await gen()).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  const put = (what: 'slots' | 'lecturers', json: object) => call(app, 'PUT', `/api/class-offerings/${o.id}/${what}`, { cookie, json })
  const senin = { day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }
  const rabu = { day: 3, startsAt: '08:00', endsAt: '10:00', roomId: null }
  const selasa = { day: 2, startsAt: '08:00', endsAt: '10:00', roomId: null }
  // A starts from the empty jadwal and saves two rows; B, also started from empty, is refused
  expect((await put('slots', { slots: [senin, rabu], before: [] })).status).toBe(200)
  const stale = await put('slots', { slots: [selasa], before: [] })
  expect([stale.status, (await stale.json()).error]).toEqual([409, { code: 'STALE_CLASS', message: 'Jadwal kelas kuliah ini baru diubah orang lain. Periksa yang tampil sekarang, lalu ubah lagi bila perlu. Tidak ada yang disimpan.' }])
  const shown = (await (await call(app, 'GET', `/api/class-offerings/${o.id}`, { cookie })).json()).slots
  expect(shown.map((s: { day: number }) => s.day)).toEqual([1, 3])
  // The rows as the page shows them (with the room's name), in another order, are the current list
  expect((await put('slots', { slots: [selasa], before: [...shown].reverse() })).status).toBe(200)
  expect((await put('slots', { slots: [senin] })).status).toBe(200)

  const [a, b] = [await makeDosen({ name: 'Bu Sari' }), await makeDosen({ name: 'Pak Made' })]
  expect((await put('lecturers', { userIds: [a.id, b.id], before: [] })).status).toBe(200)
  const staleDosen = await put('lecturers', { userIds: [a.id], before: [] })
  expect([staleDosen.status, (await staleDosen.json()).error]).toEqual([409, { code: 'STALE_CLASS', message: 'Dosen kelas kuliah ini baru diubah orang lain. Periksa yang tampil sekarang, lalu ubah lagi bila perlu. Tidak ada yang disimpan.' }])
  expect((await put('lecturers', { userIds: [a.id], before: [b.id, a.id] })).status).toBe(200)
  expect((await put('lecturers', { userIds: [b.id] })).status).toBe(200)
  expect((await db.select().from(offeringLecturers)).map((l) => l.userId)).toEqual([b.id])
})
