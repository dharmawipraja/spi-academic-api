import { and, desc, eq, isNull, lte } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { call, cookieFor, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// Absensi saya (SAK-7): a student's own absensi per mata kuliah, as the dosen's Rekap absensi counts it

const app = createApp()

// As attendance.test.ts: Saturday 2026-11-21 WITA, so the ganjil 2026 Mondays up to 2026-11-16 are held
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterAll(() => {
  vi.useRealTimers()
})

type Counts = { hadir: number; izin: number; sakit: number; alpa: number; empty: number }
type MyMeeting = { id: string; number: number | null; date: string; startsAt: string; endsAt: string; status: string | null; cancelled: boolean; materi: string | null }
type MyItem = { offeringId: string; course: { code: string; name: string }; lecturers: string[]; counts: Counts; meetings: MyMeeting[] }

const monday = { day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }

// Kelas A has MK201 and MK202 on Mondays; Ayu and Citra are in both, Budi moved to kelas B (MK301) on 2026-10-20
async function setup() {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B', code: 'FBS26B' })
  const sari = await makeDosen({ name: 'Bu Sari' })
  const offer = async (kelasId: string, code: string) => {
    const mk = await makeCourse(code, 2)
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasId, courseId: mk.id, semester: 1 }).returning())
    expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [monday] } })).status).toBe(200)
    return o
  }
  const mk201 = await offer(a.id, 'MK201')
  const mk202 = await offer(a.id, 'MK202')
  const mk301 = await offer(b.id, 'MK301')
  expect((await call(app, 'PUT', `/api/class-offerings/${mk201.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })).status).toBe(200)
  const ayu = await makeStudent({ cohortId: a.id, nim: '26FBS2001', name: 'Ayu' })
  const budi = await makeStudent({ cohortId: a.id, nim: '26FBS2002', name: 'Budi' })
  const citra = await makeStudent({ cohortId: a.id, nim: '26FBS2003', name: 'Citra' })
  const moved = new Date('2026-10-20T09:00:00+08:00')
  for (const o of [mk201, mk202]) {
    for (const s of [ayu, citra]) await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated' })
    await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated', leftAt: moved, leftReason: 'moved' })
  }
  await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: mk301.id, termId: term.id, courseId: mk301.courseId, source: 'kelas', createdAt: moved })
  await db.update(cohortMemberships).set({ endedAt: moved }).where(and(eq(cohortMemberships.studentProfileId, budi.profileId), isNull(cohortMemberships.endedAt)))
  await db.insert(cohortMemberships).values({ studentProfileId: budi.profileId, cohortId: b.id, startedAt: moved })
  const meetingOn = async (o: { id: string }, date: string) =>
    firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, date))))
  const mark = async (o: { id: string }, date: string, statuses: { studentProfileId: string; status: string }[], materi = 'Pengantar') => {
    const m = await meetingOn(o, date)
    expect((await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie: staf, json: { materi, metode: 'Ceramah', catatan: 'Hanya untuk dosen', statuses } })).status).toBe(200)
  }
  await mark(mk201, '2026-10-05', [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'alpa' }, { studentProfileId: citra.profileId, status: 'izin' }], 'Pengantar akomodasi')
  await mark(mk201, '2026-10-12', [{ studentProfileId: ayu.profileId, status: 'sakit' }, { studentProfileId: budi.profileId, status: 'hadir' }])
  await mark(mk202, '2026-11-02', [{ studentProfileId: ayu.profileId, status: 'alpa' }])
  // A cancelled Monday of MK202 (Batalkan pertemuan)
  await db.update(classMeetings).set({ cancelledReason: 'Libur' }).where(eq(classMeetings.id, (await meetingOn(mk202, '2026-10-19')).id))
  return { staf, term, a, b, mk201, mk202, mk301, ayu, budi, citra }
}

const mine = async (student: { email: string; password: string }, termId?: string) => {
  const res = await call(app, 'GET', `/api/me/absensi${termId ? `?termId=${termId}` : ''}`, { cookie: await loginAs(app, student) })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}
const rekapOf = async (staf: string, offeringId: string, profileId: string): Promise<Counts> => {
  const row = (await (await call(app, 'GET', `/api/class-offerings/${offeringId}/attendance-summary`, { cookie: staf })).json()).items
    .find((r: { studentProfileId: string }) => r.studentProfileId === profileId)
  return { hadir: row.hadir, izin: row.izin, sakit: row.sakit, alpa: row.alpa, empty: row.empty }
}
// The class's meetings up to today, newest first
const heldDates = async (offeringId: string, from = '0000-01-01', before = '9999-12-31') =>
  (await db.select({ date: classMeetings.date }).from(classMeetings).where(and(eq(classMeetings.offeringId, offeringId), lte(classMeetings.date, '2026-11-21'))).orderBy(desc(classMeetings.date)))
    .map((m) => m.date).filter((d) => d >= from && d < before)

test('a student sees their own absensi per mata kuliah: the dosen rekap\'s counts, and each meeting up to today, newest first (SAK-7)', async () => {
  const { staf, term, mk201, mk202, ayu } = await setup()
  const body = await mine(ayu)
  expect(body.term).toEqual({ id: term.id, name: 'Ganjil 2026/2027' })
  expect(body.terms).toEqual([{ id: term.id, name: 'Ganjil 2026/2027' }])
  expect(body.items.map((i: MyItem) => [i.course.code, i.lecturers])).toEqual([['MK201', ['Bu Sari']], ['MK202', []]])
  const items = body.items as MyItem[]
  const i201 = defined(items[0], 'MK201')
  const i202 = defined(items[1], 'MK202')
  // The counts are the dosen's Rekap absensi for her row
  expect(i201.counts).toEqual(await rekapOf(staf, mk201.id, ayu.profileId))
  expect(i202.counts).toEqual(await rekapOf(staf, mk202.id, ayu.profileId))
  expect(i201.counts).toMatchObject({ hadir: 1, sakit: 1, izin: 0, alpa: 0 })
  // Every Monday up to today, newest first; nothing after 2026-11-21
  expect(i201.meetings.map((m) => m.date)).toEqual(await heldDates(mk201.id))
  expect(i201.meetings.every((m) => m.date <= '2026-11-21')).toBe(true)
  const on = (i: MyItem, date: string) => i.meetings.find((m) => m.date === date)!
  expect(on(i201, '2026-10-05')).toMatchObject({ status: 'hadir', materi: 'Pengantar akomodasi', startsAt: '08:00', endsAt: '10:00', cancelled: false })
  expect(on(i201, '2026-10-12')).toMatchObject({ status: 'sakit', materi: 'Pengantar' })
  // The dosen's Catatan and Metode Pembelajaran aren't the student's to read
  expect(JSON.stringify(body)).not.toMatch(/Hanya untuk dosen|catatan|metode/)
  // A meeting the dosen hasn't filled for her has no status: belum diisi, not alpa, and it counts as empty
  expect(on(i201, '2026-11-16')).toMatchObject({ status: null, materi: null })
  expect(i201.counts.empty).toBe(i201.meetings.filter((m) => m.status === null && !m.cancelled).length)
  // Pertemuan numbers count up from the oldest, as on the dosen's list
  const numbered = i201.meetings.filter((m) => !m.cancelled).map((m) => m.number)
  expect(numbered).toEqual([...numbered].sort((x, y) => y! - x!))
  expect(numbered.at(-1)).toBe(1)
  // A cancelled meeting shows as such, with no number and no status, and isn't counted
  expect(on(i202, '2026-10-19')).toMatchObject({ cancelled: true, number: null, status: null })
  expect(i202.counts.empty).toBe(i202.meetings.filter((m) => m.status === null && !m.cancelled).length)
})

test('a student sees only their own statuses, and one who moved kelas sees each class for the days they were in it (SAK-7)', async () => {
  const { staf, mk201, mk202, mk301, citra, budi } = await setup()
  // Citra is on the same meetings as Ayu but sees only her own status
  const c = (await mine(citra)).items as MyItem[]
  expect(defined(c[0]).meetings.filter((m) => m.status !== null).map((m) => [m.date, m.status])).toEqual([['2026-10-05', 'izin']])
  expect(defined(c[0]).counts).toEqual(await rekapOf(staf, mk201.id, citra.profileId))
  // Budi left kelas A on 2026-10-20: its classes show only the Mondays before, MK301 those after
  const b = (await mine(budi)).items as MyItem[]
  expect(b.map((i) => i.course.code)).toEqual(['MK201', 'MK202', 'MK301'])
  expect(defined(b[0]).meetings.map((m) => m.date)).toEqual(await heldDates(mk201.id, '0000-01-01', '2026-10-20'))
  expect(defined(b[0]).meetings.map((m) => m.status)).toEqual(defined(b[0]).meetings.map((m) => ({ '2026-10-05': 'alpa', '2026-10-12': 'hadir' })[m.date] ?? null))
  expect(defined(b[2]).meetings.map((m) => m.date)).toEqual(await heldDates(mk301.id, '2026-10-20'))
  for (const [i, o] of [mk201, mk202, mk301].entries()) expect(defined(b[i]).counts).toEqual(await rekapOf(staf, o.id, budi.profileId))
})

test('the semester switch lists only semesters with the student\'s classes; another semester shows its own, and staff and dosen can\'t call it (SAK-7)', async () => {
  const { staf, term, ayu } = await setup()
  const old = await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })
  const older = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  const empty = await makeTerm({ academicYear: 2024, kind: 'genap', closed: true })
  const mk = await makeCourse('MK101', 2)
  const kelas25 = await makeCohort({ intakeYear: 2025, label: 'A', code: 'FBS25A' })
  for (const [t, from] of [[older, '2025-08-01'], [old, '2026-02-01']] as const) {
    const o = firstRow(await db.insert(classOfferings).values({ termId: t.id, cohortId: kelas25.id, courseId: mk.id, semester: 1 }).returning())
    await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: t.id, courseId: mk.id, source: 'manual', createdAt: new Date(`${from}T00:00:00+08:00`) })
  }
  const body = await mine(ayu)
  // The newest first: Genap comes after the Ganjil of its year
  expect(body.terms.map((t: { name: string }) => t.name)).toEqual(['Ganjil 2026/2027', 'Genap 2025/2026', 'Ganjil 2025/2026'])
  expect(body.term.id).toBe(term.id)
  const back = await mine(ayu, old.id)
  expect(back.term).toEqual({ id: old.id, name: 'Genap 2025/2026' })
  expect(back.items.map((i: MyItem) => i.course.code)).toEqual(['MK101'])
  // A semester she had no class in shows the usual one instead, so she isn't left on an empty page
  expect((await mine(ayu, empty.id)).term.id).toBe(term.id)
  for (const cookie of [staf, await cookieFor(app, 'dosen'), await cookieFor(app, 'pimpinan')])
    expect((await call(app, 'GET', '/api/me/absensi', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/absensi')).status).toBe(401)
  expect((await call(app, 'GET', `/api/me/absensi?termId=nope`, { cookie: await loginAs(app, ayu) })).status).toBe(422)
})

test('a student who continued to D2 in the same kelas sees each class once, its counts summed over both program entries (SAK-7)', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ code: 'FBS-26A', intakeYear: 2026 })
  const mk101 = await makeCourse('MK101')
  const mk102 = await makeCourse('MK102')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk101.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk101.id, mk102.id] })
  const d1 = await makeStudent({ cohortId: a.id, level: 'd1', nim: '26FBS1001', name: 'Ayu' })
  const gen = () => call(app, 'POST', '/api/class-offerings/generate', { cookie: staf, json: { termId: term.id, cohorts: [{ cohortId: a.id, semester: 1 }] } })
  expect((await gen()).status).toBe(200)
  const cont = await call(app, 'POST', `/api/students/${d1.profileId}/continue`, { cookie: staf, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, cohortId: a.id } })
  expect(cont.status, await cont.clone().text()).toBe(201)
  const d2 = await cont.json()
  expect((await gen()).status).toBe(200)
  for (const o of await db.select().from(classOfferings).where(eq(classOfferings.cohortId, a.id)))
    expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [monday] } })).status).toBe(200)
  const o101 = firstRow(await db.select().from(classOfferings).where(and(eq(classOfferings.cohortId, a.id), eq(classOfferings.courseId, mk101.id))))
  const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o101.id), eq(classMeetings.date, '2026-11-16'))))
  expect((await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie: staf, json: { materi: 'Pengantar', metode: 'Ceramah', statuses: [{ studentProfileId: d1.profileId, status: 'hadir' }] } })).status).toBe(200)
  const items = (await mine(d1)).items as MyItem[]
  expect(items.map((i) => i.course.code)).toEqual(['MK101', 'MK102'])
  const sum = async (offeringId: string) => {
    const rows = (await (await call(app, 'GET', `/api/class-offerings/${offeringId}/attendance-summary`, { cookie: staf })).json()).items
      .filter((r: { studentProfileId: string }) => [d1.profileId, d2.id].includes(r.studentProfileId))
    return rows.reduce((t: Counts, r: Counts) => ({ hadir: t.hadir + r.hadir, izin: t.izin + r.izin, sakit: t.sakit + r.sakit, alpa: t.alpa + r.alpa, empty: t.empty + r.empty }), { hadir: 0, izin: 0, sakit: 0, alpa: 0, empty: 0 })
  }
  expect(defined(items[0]).counts).toEqual(await sum(o101.id))
  expect(defined(items[0]).counts.hadir).toBe(1)
  expect(defined(items[0]).meetings.find((x) => x.date === '2026-11-16')!.status).toBe('hadir')
  expect(new Set(defined(items[0]).meetings.map((x) => x.id)).size).toBe(defined(items[0]).meetings.length)
})

test('the semester switch leaves out a semester where the student would see nothing, and an unknown semester shows the usual one (SAK-7)', async () => {
  const { term, ayu, budi, a } = await setup()
  // A later semester whose only class was cancelled (Batalkan keeps the row, marked cancelled)
  const later = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const mk = await makeCourse('MK401', 2)
  const o = firstRow(await db.insert(classOfferings).values({ termId: later.id, cohortId: a.id, courseId: mk.id, semester: 2, cancelledAt: new Date() }).returning())
  await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: later.id, courseId: mk.id, source: 'generated', leftAt: new Date(), leftReason: 'cancelled' })
  // An earlier semester Budi left (Cuti) on its first day, before any meeting
  const old = await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })
  const t = firstRow(await db.select({ startsOn: terms.startsOn }).from(terms).where(eq(terms.id, old.id)))
  const p = firstRow(await db.insert(classOfferings).values({ termId: old.id, cohortId: a.id, courseId: mk.id, semester: 2 }).returning())
  expect((await call(app, 'PUT', `/api/class-offerings/${p.id}/slots`, { cookie: await cookieFor(app), json: { slots: [monday] } })).status).not.toBe(500)
  await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: p.id, termId: old.id, courseId: mk.id, source: 'generated', leftAt: new Date(`${t.startsOn}T07:00:00+08:00`), leftReason: 'status' })
  expect((await mine(ayu)).terms.map((x: { id: string }) => x.id)).toEqual([term.id])
  expect((await mine(budi)).terms.map((x: { id: string }) => x.id)).toEqual([term.id])
  // A semester that isn't hers (an old or copied link) shows the usual one, with the switch
  const other = await mine(ayu, later.id)
  expect(other.term.id).toBe(term.id)
  expect(other.items.map((i: MyItem) => i.course.code)).toEqual(['MK201', 'MK202'])
})

test('a student in two classes of one mata kuliah (moved kelas mid-semester) sees which kelas each is, the one they are in first (SAK-7)', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B', code: 'FBS26B' })
  const mk = await makeCourse('MK201', 2)
  const moved = new Date('2026-10-20T09:00:00+08:00')
  const dewi = await makeStudent({ cohortId: a.id, nim: '26FBS2009', name: 'Dewi' })
  const ids: string[] = []
  for (const k of [a, b]) {
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: k.id, courseId: mk.id, semester: 1 }).returning())
    expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [monday] } })).status).toBe(200)
    ids.push(o.id)
  }
  await db.insert(enrollments).values({ studentProfileId: dewi.profileId, offeringId: defined(ids[0]), termId: term.id, courseId: mk.id, source: 'generated', leftAt: moved, leftReason: 'moved' })
  await db.insert(enrollments).values({ studentProfileId: dewi.profileId, offeringId: defined(ids[1]), termId: term.id, courseId: mk.id, source: 'kelas', createdAt: moved })
  for (let n = 0; n < 3; n++) {
    const items = (await mine(dewi)).items as (MyItem & { kelas: string })[]
    expect(items.map((i) => [i.offeringId, i.kelas])).toEqual([[ids[1], 'FBS26B'], [ids[0], 'FBS26A']])
  }
})

// SAK-79: Absensi saya agrees with the Rekap absensi: a meeting later today isn't listed yet, nor one dated after Tutup
test('Absensi saya leaves out a meeting later today and those dated after the day of Tutup, as the rekap does', async () => {
  const { staf, term, mk201, ayu } = await setup()
  const meeting = defined((await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, mk201.id), eq(classMeetings.date, '2026-11-23'))))[0])
  await db.update(classMeetings).set({ date: '2026-11-21', startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.id, meeting.id))
  const dates = async () => ((await mine(ayu)).items as MyItem[]).find((i) => i.course.code === 'MK201')!.meetings.map((m) => m.date)
  expect((await dates())[0]).toBe('2026-11-16')
  await db.update(terms).set({ closedAt: new Date('2026-11-10T09:00:00+08:00') }).where(eq(terms.id, term.id))
  expect((await dates())[0]).toBe('2026-11-09')
  const i201 = ((await mine(ayu)).items as MyItem[]).find((i) => i.course.code === 'MK201')!
  expect(i201.counts).toEqual(await rekapOf(staf, mk201.id, ayu.profileId))
})
