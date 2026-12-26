import { and, eq, isNull } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { call, cookieFor, createUser, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm, readXlsx } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// Staff recaps: the Kelas kuliah list by nilai progress (SAK-14), and a kelas's absensi over its classes (SAK-13)

const app = createApp()

// As attendance.test.ts: Saturday 2026-11-21 WITA, so the ganjil 2026 Mondays up to 2026-11-16 are held
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterAll(() => {
  vi.useRealTimers()
})
const ALL80 = { scoreKehadiran: '80', scoreTugas: '80', scoreSikap: '80', scorePraktik: '80', scoreUjian: '80' }

test('the Kelas kuliah list sorts by nilai progress and can hide classes whose nilai are complete (SAK-14)', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const offer = async (code: string, cancelled = false) => {
    const mk = await makeCourse(code, 2)
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1, ...(cancelled ? { cancelledAt: new Date() } : {}) }).returning())
    return o
  }
  const a = await offer('MK101') // 2 of 2
  const b = await offer('MK102') // 1 of 2
  const c = await offer('MK103', true) // cancelled, 0 of 1
  await offer('MK104') // no rows: nothing missing
  const e = await offer('MK105') // 1 of 3, and a moved row that doesn't count
  let n = 0
  const row = async (o: typeof a, scored: boolean, leftReason?: 'moved') => {
    const s = await makeStudent({ cohortId: kelas.id, nim: `26FBS${1001 + n++}` })
    await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated', ...(scored ? ALL80 : {}), ...(leftReason ? { leftReason, leftAt: new Date() } : {}) })
  }
  await row(a, true); await row(a, true)
  await row(b, true); await row(b, false)
  await row(c, false)
  await row(e, true); await row(e, false); await row(e, false); await row(e, false, 'moved')

  const codes = async (q: string) => (await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&${q}`, { cookie: staf })).json()).items.map((o: { course: { code: string } }) => o.course.code)
  // Least complete first (1/3, the cancelled 0/1 is 0 too), the complete ones (2/2, and 0/0) last
  expect(await codes('sort=nilai')).toEqual(['MK103', 'MK105', 'MK102', 'MK101', 'MK104'])
  expect((await codes('sort=nilai&dir=desc')).slice(0, 2).sort()).toEqual(['MK101', 'MK104'])
  // Only classes Tutup semester would warn about: not cancelled, a row still in the class without a final
  expect(await codes('incomplete=1&sort=nilai')).toEqual(['MK105', 'MK102'])
  const listed = (await (await call(app, 'GET', `/api/terms/${term.id}/close-preview`, { cookie: staf })).json()).incomplete.map((r: { offeringId: string }) => r.offeringId)
  expect(listed.sort()).toEqual([b.id, e.id].sort())
  // The download follows both
  const sheet = await readXlsx(await call(app, 'GET', `/api/class-offerings/export?termId=${term.id}&incomplete=1&sort=nilai`, { cookie: staf }))
  expect(sheet.slice(1).map((r) => [r[1], r[8]])).toEqual([['MK105', '1/3'], ['MK102', '1/2']])
})

// A kelas with two classes on Mondays, a cancelled one, and Budi, who moved to kelas B on 2026-10-20
async function kelasWithAbsensi() {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B', code: 'FBS26B' })
  const offer = async (kelasId: string, code: string, cancelled = false) => {
    const mk = await makeCourse(code, 2)
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasId, courseId: mk.id, semester: 1, ...(cancelled ? { cancelledAt: new Date() } : {}) }).returning())
    if (!cancelled) expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
    return o
  }
  const mk201 = await offer(a.id, 'MK201')
  const mk202 = await offer(a.id, 'MK202')
  const gone = await offer(a.id, 'MK203', true)
  const other = await offer(b.id, 'MK301')
  const ayu = await makeStudent({ cohortId: a.id, nim: '26FBS2001', name: 'Ayu' })
  const budi = await makeStudent({ cohortId: a.id, nim: '26FBS2002', name: 'Budi' })
  const moved = new Date('2026-10-20T09:00:00+08:00')
  for (const o of [mk201, mk202]) {
    await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated' })
    await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated', leftAt: moved, leftReason: 'moved' })
  }
  await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: gone.id, termId: term.id, courseId: gone.courseId, source: 'generated' })
  await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: other.id, termId: term.id, courseId: other.courseId, source: 'kelas', createdAt: moved })
  await db.update(cohortMemberships).set({ endedAt: moved }).where(and(eq(cohortMemberships.studentProfileId, budi.profileId), isNull(cohortMemberships.endedAt)))
  await db.insert(cohortMemberships).values({ studentProfileId: budi.profileId, cohortId: b.id, startedAt: moved })
  const mark = async (o: { id: string }, date: string, statuses: { studentProfileId: string; status: string }[]) => {
    const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, date))))
    expect((await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie: staf, json: { materi: 'Pengantar', metode: 'Ceramah', statuses } })).status).toBe(200)
  }
  await mark(mk201, '2026-10-05', [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'alpa' }])
  await mark(mk201, '2026-10-12', [{ studentProfileId: ayu.profileId, status: 'sakit' }, { studentProfileId: budi.profileId, status: 'hadir' }])
  await mark(mk202, '2026-10-05', [{ studentProfileId: ayu.profileId, status: 'izin' }])
  await mark(mk202, '2026-11-02', [{ studentProfileId: ayu.profileId, status: 'alpa' }])
  return { staf, term, a, b, mk201, mk202, ayu, budi }
}
const rekap = (cookie: string, kelasId: string, termId: string) => call(app, 'GET', `/api/cohorts/${kelasId}/attendance-summary?termId=${termId}`, { cookie })
type Counts = { hadir: number; izin: number; sakit: number; alpa: number; empty: number }

test('a kelas rekap absensi has each class\'s own rekap per student, and their totals (SAK-13)', async () => {
  const { staf, term, a, mk201, mk202, ayu, budi } = await kelasWithAbsensi()
  const res = await rekap(staf, a.id, term.id)
  expect(res.status).toBe(200)
  const body = await res.json()
  // Not the cancelled MK203, nor kelas B's MK301
  expect(body.classes).toEqual([{ offeringId: mk201.id, code: 'MK201', name: 'Mata Kuliah MK201' }, { offeringId: mk202.id, code: 'MK202', name: 'Mata Kuliah MK202' }])
  expect(body.rows.map((r: { name: string; left: boolean }) => [r.name, r.left])).toEqual([['Ayu', false], ['Budi', true]])
  // Every cell is that class's own rekap; Budi counts only the Mondays before his move
  for (const [i, o] of [mk201, mk202].entries()) {
    const own = (await (await call(app, 'GET', `/api/class-offerings/${o.id}/attendance-summary`, { cookie: staf })).json()).items
    for (const r of body.rows) {
      const mine = own.find((x: { studentProfileId: string }) => x.studentProfileId === r.studentProfileId)
      expect(r.cells[i]).toEqual(mine ? { hadir: mine.hadir, izin: mine.izin, sakit: mine.sakit, alpa: mine.alpa, empty: mine.empty } : null)
    }
  }
  const row = (id: string) => body.rows.find((r: { studentProfileId: string }) => r.studentProfileId === id)
  // Held Mondays from 2026-08-03 to 2026-11-16: 16; Budi's before 2026-10-20: 12
  expect(row(ayu.profileId).total).toEqual({ hadir: 1, izin: 1, sakit: 1, alpa: 1, empty: 28 })
  expect(row(budi.profileId).total).toEqual({ hadir: 1, izin: 0, sakit: 0, alpa: 1, empty: 22 })
  const sum = (cells: (Counts | null)[]) => cells.reduce<Counts>((t, c) => (c ? { hadir: t.hadir + c.hadir, izin: t.izin + c.izin, sakit: t.sakit + c.sakit, alpa: t.alpa + c.alpa, empty: t.empty + c.empty } : t), { hadir: 0, izin: 0, sakit: 0, alpa: 0, empty: 0 })
  for (const r of body.rows) expect(r.total).toEqual(sum(r.cells))
})

// SAK-105: Pimpinan has no Kelas page (owner, 2026-11-30: Pimpinan reads Mahasiswa, Kelas kuliah, Magang and Mitra) and reads
// each kelas kuliah's own rekap, so the kelas rekap and its download are Staf Akademik's alone
test('a kelas rekap absensi is for Staf Akademik, and names an unknown kelas or semester (SAK-13)', async () => {
  const { term, a } = await kelasWithAbsensi()
  const pimpinan = await loginAs(app, await createUser({ roles: ['pimpinan'] }))
  expect((await rekap(pimpinan, a.id, term.id)).status).toBe(403)
  expect((await call(app, 'GET', `/api/cohorts/${a.id}/attendance-summary/export?termId=${term.id}`, { cookie: pimpinan })).status).toBe(403)
  expect((await rekap(await loginAs(app, await makeDosen({ name: 'Pak Dosen' })), a.id, term.id)).status).toBe(403)
  expect((await rekap(await loginAs(app, await createUser({ roles: ['admin_sistem'] })), a.id, term.id)).status).toBe(403)
  const staf = await cookieFor(app)
  const missing = '00000000-0000-4000-8000-000000000000'
  expect((await (await rekap(staf, missing, term.id)).json()).error.code).toBe('COHORT_NOT_FOUND')
  expect((await (await rekap(staf, a.id, missing)).json()).error.code).toBe('TERM_NOT_FOUND')
})

test('a kelas rekap absensi downloads as Excel, and the download is audited (SAK-13)', async () => {
  const { staf, term, a } = await kelasWithAbsensi()
  const res = await call(app, 'GET', `/api/cohorts/${a.id}/attendance-summary/export?termId=${term.id}`, { cookie: staf })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="rekap-absensi-FBS26A-Ganjil-2026-2027.xlsx"')
  const rows = await readXlsx(res)
  expect(rows[0]).toEqual(['NIM', 'Nama', 'Keterangan', 'MK201 Hadir', 'MK201 Izin', 'MK201 Sakit', 'MK201 Alpa', 'MK202 Hadir', 'MK202 Izin', 'MK202 Sakit', 'MK202 Alpa', 'Total Hadir', 'Total Izin', 'Total Sakit', 'Total Alpa', 'Belum diisi'])
  expect(rows.slice(1)).toEqual([
    ['26FBS2001', 'Ayu', '', '1', '0', '1', '0', '0', '1', '0', '1', '1', '1', '1', '1', '28'],
    ['26FBS2002', 'Budi', 'Berhenti ikut', '1', '0', '0', '1', '0', '0', '0', '0', '1', '0', '0', '1', '22'],
  ])
  const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'cohort.absensi_exported'))
  expect(audit).toMatchObject([{ entityType: 'cohort', entityId: a.id, after: { termId: term.id, count: 2 } }])
})

test('a kelas rekap absensi lists a student once over their programs, and only one with no row left in its classes as gone (SAK-13)', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ code: 'FBS-26A', intakeYear: 2026 })
  const b = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  const mk101 = await makeCourse('MK101')
  const mk102 = await makeCourse('MK102')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk101.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk101.id, mk102.id] })
  const d1 = await makeStudent({ cohortId: a.id, level: 'd1', nim: '26FBS1001', name: 'Ayu' })
  const gen = () => call(app, 'POST', '/api/class-offerings/generate', { cookie: staf, json: { termId: term.id, cohorts: [{ cohortId: a.id, semester: 1 }] } })
  expect((await gen()).status).toBe(200)
  // Ayu continues to D2 in the same kelas mid-semester: her D1 row stays her seat in MK101, and D2 takes MK102
  const cont = await call(app, 'POST', `/api/students/${d1.profileId}/continue`, { cookie: staf, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, cohortId: a.id } })
  expect(cont.status, await cont.clone().text()).toBe(201)
  const d2 = await cont.json()
  expect((await gen()).status).toBe(200)
  // Budi of kelas B retakes MK101 in kelas A's class, added by hand
  const budi = await makeStudent({ cohortId: b.id, level: 'd1', nim: '26FBS1002', name: 'Budi' })
  const o101 = firstRow(await db.select().from(classOfferings).where(and(eq(classOfferings.cohortId, a.id), eq(classOfferings.courseId, mk101.id))))
  await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: o101.id, termId: term.id, courseId: mk101.id, source: 'manual' })

  const body = await (await rekap(staf, a.id, term.id)).json()
  expect(body.classes.map((c: { code: string }) => c.code)).toEqual(['MK101', 'MK102'])
  const rows = body.rows.map((r: { studentProfileId: string; name: string; left: boolean; cells: unknown[] }) => [r.name, r.studentProfileId, r.left, r.cells.map((c) => c !== null)])
  expect(rows).toEqual([['Ayu', d2.id, false, [true, true]], ['Budi', budi.profileId, false, [true, false]]])
})
