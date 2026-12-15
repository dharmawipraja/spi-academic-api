// Two requests at the same instant, a few times over. Each pair once broke a rule or could deadlock; the rule is checked
// in the database afterwards. For a longer shake before a release: RACE_N=30 pnpm vitest run test/races.test.ts
import { expect, test } from 'vitest'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { checkData } from '../src/db/invariants.ts'
import { and, eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { classOfferings, enrollments, offeringLecturers } from '../src/modules/offerings/schema.ts'
import { employeeCourses, employeeProfiles } from '../src/modules/employees/schema.ts'
import { curriculumPackageCourses } from '../src/modules/curriculum/schema.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, setStatus, sheetFile, tookCourse, upload as uploadFile } from './helpers.ts'
import { removeLatestPeriod } from '../src/modules/students/periods.ts'
import { gradeAll, makeCandidate, makeRound, passNilai } from './graduation-helpers.ts'
import { fakeDrive } from './fake-drive.ts'
import { fakeMail } from './fake-mail.ts'
import { users } from '../src/modules/auth/schema.ts'
import { UNUSABLE_PASSWORD_HASH } from '../src/lib/passwords.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const N = Number(process.env.RACE_N ?? 4)
// Each round builds its own students, so a long run (RACE_N=30) needs more than vitest's 5 s
const TIMEOUT = 10_000 + N * 2_000
const count = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))].length
const broken = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const upload = (cookie: string, profileId: string) => {
  const body = new FormData()
  body.set('studentProfileId', profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  return app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body })
}
const uploadTugasAkhir = async (cookie: string, profileId: string) => {
  const body = new FormData()
  body.set('studentProfileId', profileId)
  body.set('file', new File([PDF], 'tugas-akhir.pdf'))
  return app.request('/api/magang/tugas-akhir', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body })
}
// The upload reads kasir and sends the file to Drive before its transaction, so the other request waits a little longer
// each round (0 to 8 ms) to let either one lock the student first
const after = <T>(i: number, run: () => Promise<T>) => new Promise<T>((done) => setTimeout(() => done(run()), (i % 5) * 2))
// The student is In house and their one magang ended as Kembali with the laporan in (the upload never makes Lulus)
const laporanAfterKembali = (profileId: string) => count(sql`select 1 from current_periods p join magang m on m.student_profile_id = p.student_profile_id
  where p.student_profile_id = ${profileId} and p.status = 'in_house' and m.ended_as = 'kembali' and m.laporan_drive_id is not null
  and (select count(*) from magang o where o.student_profile_id = p.student_profile_id) = 1`)
// The pembimbing is the ongoing magang's
const underInactiveDosen = sql`select s.nim from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id
  join magang m on m.student_profile_id = p.id and m.ended_as is null
  where cp.status = 'training' and not exists (select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = m.supervisor_id and u.is_active)`

test(`magang never starts under a dosen who is switched off or loses the role at that moment (x${N})`, async () => {
  const staff = await cookieFor(app)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const hotel = await makePartner()
  const start = (profileId: string, supervisorId: string) =>
    call(app, 'POST', '/api/magang/start', { cookie: staff, json: { target: { ids: [profileId] }, ojtPartnerId: hotel.id, supervisorId } })
  for (let i = 0; i < N; i++) {
    // Mulai magang while the dosen is switched off
    const off = await makeDosen({ name: `Dosen A${i}` })
    const a = await makeStudent({ nim: `26FBS10${i}1`, jurusan: 'FBS', level: 'd1' })
    const one = await Promise.all([start(a.profileId, off.id), call(app, 'PATCH', `/api/users/${off.id}`, { cookie: admin, json: { isActive: false } })])
    // ...and while the dosen role is taken away
    const demoted = await makeDosen({ name: `Dosen B${i}` })
    const b = await makeStudent({ nim: `26FBS10${i}2`, jurusan: 'FBS', level: 'd1' })
    const two = await Promise.all([start(b.profileId, demoted.id), call(app, 'PUT', `/api/users/${demoted.id}/roles`, { cookie: admin, json: { roles: ['pimpinan'] } })])
    for (const r of [...one, ...two]) expect(r.status, await r.clone().text()).toBeLessThan(500)
    // Exactly one of each pair wins: the magang starts and the dosen stays, or the dosen goes and the magang is refused
    for (const pair of [one, two]) expect(pair.map((r) => r.status).filter((c) => c === 200), await pair[0].clone().text()).toHaveLength(1)
  }
  expect(await count(underInactiveDosen)).toBe(0)
}, TIMEOUT)

// Urungkan kembali reopens the magang under a replacement dosen, who is share-locked and checked; switching that dosen off
// takes the lock the other way. Exactly one wins, and no Training student is left under a dosen who is switched off.
test(`two Admin Sistem taking each other's role or switching each other off at once leave one active admin (x${N})`, async () => {
  for (let i = 0; i < N; i++) {
    // Only this round's pair counts as admins
    await ownerDb.execute(sql`update users set is_active = false where id in (select user_id from user_roles where role = 'admin_sistem')`)
    const [a, b] = [await createUser({ roles: ['admin_sistem', 'dosen'] }), await createUser({ roles: ['admin_sistem', 'dosen'] })]
    const [ca, cb] = [await loginAs(app, a), await loginAs(app, b)]
    const answers = i % 2
      ? await Promise.all([call(app, 'PUT', `/api/users/${b.id}/roles`, { cookie: ca, json: { roles: ['dosen'] } }), call(app, 'PUT', `/api/users/${a.id}/roles`, { cookie: cb, json: { roles: ['dosen'] } })])
      : await Promise.all([call(app, 'PATCH', `/api/users/${b.id}`, { cookie: ca, json: { isActive: false } }), call(app, 'PATCH', `/api/users/${a.id}`, { cookie: cb, json: { isActive: false } })])
    // The second is refused by the service (LAST_ADMIN) or, when the first already landed, by the role gate or a lost session
    expect(answers.map((r) => r.status).sort()).toEqual([200, expect.any(Number)])
    expect(answers.map((r) => r.status)).not.toContain(500)
    expect(await count(sql`select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'admin_sistem' where u.is_active`)).toBe(1)
  }
}, TIMEOUT)

test(`Urungkan kembali under a replacement dosen and switching that dosen off at once never leave Training under an inactive dosen (x${N})`, async () => {
  const staff = await cookieFor(app)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const hotel = await makePartner()
  for (let i = 0; i < N; i++) {
    const old = await makeDosen({ name: `Dosen E${i}` })
    const replacement = await makeDosen({ name: `Dosen F${i}` })
    const s = await makeStudent({ nim: `26FBS3${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: hotel.id, supervisorId: old.id })
    // Back from the tempat magang, then the old dosen is switched off (allowed: the magang has ended)
    expect((await call(app, 'POST', '/api/magang/return', { cookie: staff, json: { target: { ids: [s.profileId] } } })).status).toBe(200)
    expect((await call(app, 'PATCH', `/api/users/${old.id}`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
    const undoIt = () => call(app, 'POST', '/api/magang/undo', { cookie: staff, json: { ids: [s.profileId], step: 'kembali', supervisorId: replacement.id } })
    const off = () => call(app, 'PATCH', `/api/users/${replacement.id}`, { cookie: admin, json: { isActive: false } })
    // Odd rounds hold the undo back, even rounds the switch-off, so each gets to lock the dosen first
    const [undone, switched] = await Promise.all(i % 2 ? [after(i, undoIt), off()] : [undoIt(), after(i, off)])
    const answers = `${await undone.clone().text()} ${await switched.clone().text()}`
    for (const r of [undone, switched]) expect(r.status, answers).toBeLessThan(500)
    if (undone.status === 200 && (await undone.clone().json()).changed === 1) {
      // The undo first: the magang runs under the replacement, who then can't be switched off
      expect([switched.status, (await switched.json()).error.code], answers).toEqual([409, 'STILL_SUPERVISING'])
    } else {
      // The switch-off first: the replacement is no dosen to put the student under, and the student stays In house
      expect([switched.status, undone.status], answers).toEqual([200, 400])
      expect(await count(sql`select 1 from current_periods where student_profile_id = ${s.profileId} and status = 'in_house'`), answers).toBe(1)
    }
    expect(await count(underInactiveDosen)).toBe(0)
    expect(await broken(), answers).toEqual([])
  }
}, TIMEOUT)

test(`Tandai sudah bayar and Catat kehadiran dan tutup on the same students never deadlock, and leave one outcome (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const round = await makeRound({ name: `G${i}`, registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' })
    const ids: string[] = []
    for (let n = 0; n < 12; n++) {
      const s = await makeStudent({ nim: `24FBS${i}${String(n).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1' })
      // Lunas and not ticked: Belum bayar
      ids.push((await makeCandidate({ profileId: s.profileId, roundId: round.id })).id)
    }
    const [close, act] = await Promise.all([
      call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie: one, json: { hadir: [] } }),
      call(app, 'POST', '/api/graduation-candidates/actions', { cookie: two, json: { action: 'tandai_bayar', ids: [...ids].reverse() } }),
    ])
    expect(close.status, await close.clone().text()).toBe(200)
    expect(act.status, await act.clone().text()).toBe(200)
    // Whichever went first, the round is closed and every entry has what it ended as: all Tidak ikut "belum bayar biaya
    // wisuda" (the tick then skips the waiting students), or all Tidak hadir (ticked first, so Terdaftar, and nobody marked Hadir)
    expect(await count(sql`select distinct outcome from wisuda_entries where round_id = ${round.id}`)).toBe(1)
    expect(await count(sql`select 1 from wisuda_entries where round_id = ${round.id} and outcome is null`)).toBe(0)
  }
  expect(await count(sql`select 1 from wisuda_entries e join student_profiles p on p.id = e.student_profile_id where p.alumni_status is null`)).toBe(0)
}, TIMEOUT)

test(`Koreksi kehadiran to Tidak hadir and Buka gelombang wisuda baru at once put the student in the new gelombang once (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const closed = await makeRound({ name: `K${i}`, registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z', closed: true })
    const s = await makeStudent({ nim: `24HK${String(i).padStart(4, '0')}`, jurusan: 'HK', level: 'd1', status: 'lulus', alumniStatus: 'alumni' })
    // Hadir at the closed gelombang, with a laporan any new gelombang takes
    const record = await makeCandidate({ profileId: s.profileId, roundId: closed.id, outcome: 'hadir', laporanOn: '2026-01-02' })
    const fix = () => call(app, 'POST', `/api/graduation-rounds/${closed.id}/attendance-fix`, { cookie: one, json: { id: record.id, hadir: false, reason: 'Tidak datang' } })
    const open = () => call(app, 'POST', '/api/graduation-rounds', { cookie: two, json: { name: `K${i} berikutnya`, registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar' } })
    const [fixed, opened] = await Promise.all(i % 2 ? [after(i, fix), open()] : [fix(), after(i, open)])
    expect([fixed.status, opened.status], `${await fixed.clone().text()} ${await opened.clone().text()}`).toEqual([204, 201])
    // Koreksi first: waiting, and the new gelombang takes them in; the gelombang first: Koreksi puts them in it
    const next = (await opened.json()).id as string
    expect(await count(sql`select 1 from wisuda_status where record_id = ${record.id} and round_id = ${next} and word = 'terdaftar'`)).toBe(1)
    expect(await broken()).toEqual([])
    // Out of the way for the next round: Hapus gelombang (its ceremony is still to come)
    expect((await call(app, 'DELETE', `/api/graduation-rounds/${next}`, { cookie: two })).status).toBe(200)
  }
}, TIMEOUT)

test(`a kelas move and Buat kelas kuliah for the old kelas at once leave the student only in the new kelas's classes (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const courseIds = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  await makePackage({ semester: 1, courseIds })
  for (let i = 0; i < N; i++) {
    // A kelas label is at most 3 characters: base 36 keeps it there up to 1,296 rounds
    const tag = i.toString(36).toUpperCase().padStart(2, '0')
    const a = await makeCohort({ intakeYear: 2026, label: `A${tag}` })
    const b = await makeCohort({ intakeYear: 2026, label: `B${tag}` })
    await call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: b.id, semester: 1 }] } })
    const s = await makeStudent({ cohortId: a.id, nim: `26FBS7${String(i).padStart(4, '0')}` })
    // Kelas A has no classes yet: the run makes them while the student is leaving A
    const [gen, move] = await Promise.all([
      call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: a.id, semester: 1 }] } }),
      call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: two, json: { cohortId: b.id } }),
    ])
    expect([gen.status, move.status], `${await gen.clone().text()} ${await move.clone().text()}`).toEqual([200, 200])
    // Rows the move left stay, marked moved; none is still held
    expect(await count(sql`select 1 from enrollments e join class_offerings o on o.id = e.offering_id where e.student_profile_id = ${s.profileId} and o.cohort_id = ${a.id} and (e.left_reason is null or e.left_reason = 'status')`)).toBe(0)
  }
}, TIMEOUT)

test(`Urungkan of a Lulus and a gelombang change of its kelas at once never leave the student in a kelas of another gelombang (x${N})`, async () => {
  const cookie = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const tag = i.toString(36).toUpperCase().padStart(2, '0')
    const kelas = await makeCohort({ intakeYear: 2026, label: `L${tag}` })
    const s = await makeStudent({ cohortId: kelas.id, nim: `26FBS8${String(i).padStart(4, '0')}`, level: 'd1' })
    await setStatus(s.profileId, 'lulus')
    // Lulus left the kelas empty, so the gelombang may change; the Urungkan opens the membership again only while it fits
    const [, wave] = await Promise.all([
      after(i, () => db.transaction((tx) => removeLatestPeriod(tx, s.profileId))),
      call(app, 'PATCH', `/api/cohorts/${kelas.id}`, { cookie, json: { intakeWave: 'non_reguler' } }),
    ])
    expect([200, 409]).toContain(wave.status)
    expect((await broken()).filter((n) => n.includes('kelas'))).toEqual([])
  }
}, TIMEOUT)

// Tutup semester takes the same locks as Aktifkan; a kelas move either lands before it or finds the term frozen
test(`Tutup semester at the same moment as a kelas move freezes the roster or lets the move land first (x${N})`, async () => {
  const cookie = await cookieFor(app)
  const other = await cookieFor(app)
  const mk = await makeCourse('MK101', 3)
  await makePackage({ semester: 1, courseIds: [mk.id] })
  for (let i = 0; i < N; i++) {
    const term = await makeTerm({ academicYear: 2030 + i, kind: 'ganjil', isActive: true })
    const a = await makeCohort({ intakeYear: 2026, label: `A${i}` })
    const b = await makeCohort({ intakeYear: 2026, label: `B${i}` })
    const s = await makeStudent({ cohortId: a.id, nim: `26FBS7${String(i).padStart(3, '0')}` })
    for (const k of [a, b]) await db.insert(classOfferings).values({ termId: term.id, cohortId: k.id, courseId: mk.id, semester: 1 })
    await ownerDb.execute(sql`insert into enrollments (student_profile_id, offering_id, source) select ${s.profileId}, id, 'kelas' from class_offerings where term_id = ${term.id} and cohort_id = ${a.id}`)
    const [close, move] = await Promise.all([
      call(app, 'POST', `/api/terms/${term.id}/close`, { cookie }),
      call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: other, json: { cohortId: b.id } }),
    ])
    expect([close.status, move.status], await move.clone().text()).toEqual([200, 200])
    // Close first: A's row still held, no row in B. Move first: A's row marked moved, B's held. Nothing in between
    const rows = await db.select({ cohortId: classOfferings.cohortId, left: enrollments.leftReason }).from(enrollments)
      .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(eq(enrollments.studentProfileId, s.profileId))
    const byKelas = (id: string) => rows.filter((r) => r.cohortId === id).map((r) => r.left)
    const outcome = [byKelas(a.id), byKelas(b.id)]
    expect([[[null], []], [['moved'], [null]]], `round ${i}: ${JSON.stringify(outcome)}`).toContainEqual(outcome)
    await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
  }
}, TIMEOUT)

// Tutup semester takes the class-rows lock exclusive and Simpan nilai takes it shared (after the rounds lock), so a dosen's
// save lands before the close or reads the closed term and is refused; never a dosen write after closed_at
async function dosenClass(i: number, term: { id: string }) {
  const kelas = await makeCohort({ intakeYear: 2026, label: `T${i}` })
  const s = await makeStudent({ cohortId: kelas.id, nim: `26FBS8${String(i).padStart(3, '0')}` })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse(`TS${i}`)).id, semester: 1 }).returning({ id: classOfferings.id }))
  const e = firstRow(await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id }).returning({ id: enrollments.id }))
  const d = await makeDosen({ name: `Dosen T${i}` })
  await db.insert(offeringLecturers).values({ offeringId: o.id, userId: d.id })
  const dosen = await loginAs(app, d)
  const save = () => call(app, 'PUT', `/api/class-offerings/${o.id}/nilai`, { cookie: dosen, json: { rows: [{ enrollmentId: e.id, scores: { ujian: 70 } }] } })
  return { enrollmentId: e.id, offeringId: o.id, save }
}

test('Simpan nilai waits while Tutup semester holds the class rows, then reads the closed term', async () => {
  const term = await makeTerm({ academicYear: 2040, kind: 'ganjil', isActive: true })
  const { enrollmentId, save } = await dosenClass(99, term)
  let pending: Promise<Response> | undefined
  let settled = false
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(7101947)`)
    pending = save().finally(() => { settled = true })
    await new Promise((done) => setTimeout(done, 300))
    expect(settled).toBe(false)
    // Closed past its 14 nilai days (R5), so the dosen's save it waited for must now be refused
    await tx.execute(sql`update terms set closed_at = now() - interval '20 days' where id = ${term.id}`)
  })
  const res = await pending!
  expect([res.status, (await res.json()).error?.code]).toEqual([409, 'NILAI_DITUTUP'])
  expect(defined((await db.select({ ujian: enrollments.scoreUjian }).from(enrollments).where(eq(enrollments.id, enrollmentId)))[0]).ujian).toBeNull()
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
})

// Every class change (here: taking a student out) takes the class-rows lock shared before it checks the semester, so it
// waits while Tutup semester holds it and then reads the closed term; never a change after closed_at
test('a class change waits while Tutup semester holds the class rows, then reads the closed term', async () => {
  const term = await makeTerm({ academicYear: 2041, kind: 'ganjil', isActive: true })
  const { enrollmentId, offeringId } = await dosenClass(98, term)
  const staff = await cookieFor(app)
  let pending: Promise<Response> | undefined
  let settled = false
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(7101947)`)
    pending = call(app, 'DELETE', `/api/class-offerings/${offeringId}/enrollments/${enrollmentId}`, { cookie: staff }).finally(() => { settled = true })
    await new Promise((done) => setTimeout(done, 300))
    expect(settled).toBe(false)
    await tx.execute(sql`update terms set closed_at = now() where id = ${term.id}`)
  })
  const res = await pending!
  expect([res.status, (await res.json()).error?.code]).toEqual([409, 'TERM_CLOSED'])
  expect(defined((await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.id, enrollmentId)))[0]).leftReason).toBeNull()
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
})

// Ubah tanggal semester locks the term row and then every class row; an enrolment share-locks a class row and then the
// term row (its foreign key). It takes the class-rows lock exclusive first, as Tutup does, so it waits for a class change
// instead of deadlocking with one
test('Ubah tanggal semester waits while a class change holds the class rows', async () => {
  const term = await makeTerm({ academicYear: 2042, kind: 'ganjil', isActive: true })
  const staff = await cookieFor(app)
  let pending: Promise<Response> | undefined
  let settled = false
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(7101947)`)
    pending = call(app, 'PATCH', `/api/terms/${term.id}`, { cookie: staff, json: { startsOn: '2042-08-01', endsOn: '2043-01-30' } }).finally(() => { settled = true })
    await new Promise((done) => setTimeout(done, 300))
    expect(settled).toBe(false)
  })
  expect((await pending!).status).toBe(200)
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
})

// A dosen writes nilai for 14 days after Tutup (R5), so the save lands whichever goes first, and neither waits forever
test(`Tutup semester and a dosen's Simpan nilai at once: both go through, in either order (x${N})`, async () => {
  const staff = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const term = await makeTerm({ academicYear: 2050 + i, kind: 'ganjil', isActive: true })
    const { enrollmentId, save } = await dosenClass(i, term)
    const close = () => call(app, 'POST', `/api/terms/${term.id}/close`, { cookie: staff })
    const [closed, saved] = await Promise.all(i % 2 ? [after(i, close), save()] : [close(), after(i, save)])
    const answers = `${await closed.clone().text()} ${await saved.clone().text()}`
    expect([closed.status, saved.status], answers).toEqual([200, 200])
    const e = firstRow(await db.select({ ujian: enrollments.scoreUjian }).from(enrollments).where(eq(enrollments.id, enrollmentId)))
    expect(e.ujian, answers).toBe('70.00')
    await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
  }
}, TIMEOUT)

// Buat kelas kuliah reads the active semester while another staff member activates a different one. The run must see
// one of the two, never "no active semester" in between.
test(`Buat kelas kuliah during Aktifkan semester never answers "Belum ada semester yang berjalan" (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  let running = (await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })).id
  // Time only moves forward, so each round activates a newer term; the run is for one after all of them
  const later = await makeTerm({ academicYear: 2099, kind: 'ganjil' })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  for (let i = 0; i < N; i++) {
    const next = await makeTerm({ academicYear: 2027 + i, kind: 'ganjil' })
    // Tutup first: Mulai refuses while the running term is open
    expect((await call(app, 'POST', `/api/terms/${running}/close`, { cookie: two })).status).toBe(200)
    running = next.id
    const [gen, act] = await Promise.all([
      call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: later.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } }),
      call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie: two }),
    ])
    expect([gen.status, act.status], await gen.clone().text()).toEqual([200, 200])
  }
}, TIMEOUT)

test(`Kembali dari tempat magang and Unggah laporan akhir on one Training student leave one consistent outcome (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `26FBS8${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ...placed })
    const [kembali, up] = await Promise.all([
      after(i, () => call(app, 'POST', '/api/magang/return', { cookie: one, json: { target: { ids: [s.profileId] } } })),
      upload(two, s.profileId),
    ])
    // Kembali first: the laporan takes the returned student; the laporan first: Kembali skips a student no longer Training
    expect([kembali.status, up.status], `${await kembali.clone().text()} ${await up.clone().text()}`).toEqual([200, 200])
    expect(await laporanAfterKembali(s.profileId)).toBe(1)
    expect(await broken()).toEqual([])
  }
}, TIMEOUT)

test(`Urungkan kembali and Unggah laporan akhir on one returned student never leave a laporan on a running magang (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `26FBS9${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ...placed })
    expect((await (await call(app, 'POST', '/api/magang/return', { cookie: one, json: { target: { ids: [s.profileId] } } })).json()).changed).toBe(1)
    const [undo, up] = await Promise.all([
      after(i, () => call(app, 'POST', '/api/magang/undo', { cookie: one, json: { ids: [s.profileId], step: 'kembali' } })),
      upload(two, s.profileId),
    ])
    // Urungkan first: Training again, and the laporan ends the reopened magang; the laporan first: the undo is a stale step
    expect([undo.status, up.status], `${await undo.clone().text()} ${await up.clone().text()}`).toEqual([200, 200])
    expect(await laporanAfterKembali(s.profileId)).toBe(1)
    expect(await broken()).toEqual([])
  }
}, TIMEOUT)

// Every grader of the ujian laporan given, the penguji at 0 and the pembimbing at 80: an average of 26.67, which passes
async function passOnPembimbing(profileId: string) {
  await gradeAll(profileId, 'ujian_laporan', 0)
  await ownerDb.execute(sql`update exam_grades set score_format = 80, score_bimbingan = 80, score_ketepatan = 80
    where role = 'pembimbing' and magang_id = (select magang_id from latest_magang where student_profile_id = ${profileId})`)
}

test(`Luluskan and Simpan nilai failing the ujian laporan magang on one student: never Lulus on a failed nilai (x${N})`, async () => {
  const order = new Set<string>()
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (let i = 0; i < N; i++) {
    // Training, then the laporan (which recorded the Kembali), lunas, and a nilai ujian laporan magang that passes only on
    // its pembimbing's aspects (both penguji at 0): ready for Luluskan, and the pembimbing's 0 takes the average to 0
    const s = await makeStudent({ nim: `26FBS4${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ...placed })
    expect(await (await upload(one, s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passOnPembimbing(s.profileId)
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const fail = () => call(app, 'PATCH', '/api/magang/nilai', { cookie: two, json: { studentProfileId: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', scores: { format: 0, bimbingan: 0, ketepatan: 0 } } })
    // Odd rounds hold Luluskan back, even rounds the nilai, so each gets to lock the student first
    const [lulus, nilai] = await Promise.all(i % 2 ? [after(i, press), fail()] : [press(), after(i, fail)])
    const answers = `${await lulus.clone().text()} ${await nilai.clone().text()}`
    expect(lulus.status, answers).toBe(200)
    const { changed, skipped } = await lulus.json() as { changed: number; skipped: { reason: string }[] }
    order.add(changed === 1 ? 'luluskan' : 'nilai')
    if (changed === 1) {
      // Luluskan first: the nilai is locked once Lulus
      expect([nilai.status, (await nilai.json()).error.code], answers).toEqual([409, 'NILAI_TERKUNCI'])
    } else {
      // The nilai first: Luluskan names it
      expect([nilai.status, skipped.map((x) => x.reason)], answers).toEqual([200, ['NILAI_TIDAK_LULUS']])
      expect(await count(sql`select 1 from wisuda_records where student_profile_id = ${s.profileId}`)).toBe(0)
    }
    expect(await broken()).toEqual([])
  }
  // shortcut: the timing decides which goes first, so only a long run (RACE_N >= 10) is checked for both
  if (N >= 10) expect([...order].sort()).toEqual(['luluskan', 'nilai'])
}, TIMEOUT)

// SAK-111: with no Total bayar at kasir, Luluskan reads the tick Lunas, dikonfirmasi keuangan. An untick at the same moment
// lands before Luluskan reads it (skipped, no wisuda record) or after the Lulus (which stays, as a kasir change would leave it)
test(`Luluskan and an untick of Lunas, dikonfirmasi keuangan on one student: Lulus only on a tick it read (x${N})`, async () => {
  const order = new Set<string>()
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `26FBS7${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', totalFee: null, ...placed })
    expect(await (await upload(one, s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passNilai(s.profileId)
    expect((await call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: two, json: { confirmed: true } })).status).toBe(200)
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const untick = () => call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: two, json: { confirmed: false } })
    const [lulus, off] = await Promise.all(i % 2 ? [after(i, press), untick()] : [press(), after(i, untick)])
    const answers = `${await lulus.clone().text()} ${await off.clone().text()}`
    expect([lulus.status, off.status], answers).toEqual([200, 200])
    const { changed, skipped } = await lulus.json() as { changed: number; skipped: { reason: string }[] }
    // The audit rows are written in commit order under the gelombang lock both take: the untick's id after the Lulus when Luluskan went first
    const { lulusId, untickId } = firstRow([...await ownerDb.execute(sql`select
      (select max(id) from audit_logs where action = 'student.lulus' and entity_id = ${s.profileId}) as "lulusId",
      (select max(id) from audit_logs where action = 'student.lunas_confirmed' and entity_id = ${s.profileId}) as "untickId"`)] as { lulusId: number | null; untickId: number }[])
    if (changed === 1) {
      order.add('luluskan')
      expect(Number(lulusId) < Number(untickId), answers).toBe(true)
    } else {
      order.add('untick')
      expect(skipped.map((x) => x.reason), answers).toEqual(['BIAYA_KULIAH_BELUM_LUNAS'])
      expect(await count(sql`select 1 from wisuda_records where student_profile_id = ${s.profileId}`)).toBe(0)
    }
    expect(await broken()).toEqual([])
  }
  // shortcut: the timing decides which goes first, so only a long run (RACE_N >= 10) is checked for both
  if (N >= 10) expect([...order].sort()).toEqual(['luluskan', 'untick'])
}, TIMEOUT)

// SAK-111: closing a gelombang reads the wisuda word, which the tick decides with no Total bayar. An untick at the same
// moment leaves the Terdaftar student Tidak hadir (closed first) or Tidak ikut "biaya kuliah belum lunas" (untick first)
test(`Catat kehadiran dan tutup and an untick of Lunas, dikonfirmasi keuangan: one outcome, never a deadlock (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const round = await makeRound({ name: `GU${i}`, registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' })
    const s = await makeStudent({ nim: `24FBS8${String(i).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1', status: 'lulus', totalFee: null })
    await makeCandidate({ profileId: s.profileId, roundId: round.id, feePaid: true })
    expect((await call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: two, json: { confirmed: true } })).status).toBe(200)
    const close = () => call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie: one, json: { hadir: [] } })
    const untick = () => call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: two, json: { confirmed: false } })
    const [closed, off] = await Promise.all(i % 2 ? [after(i, close), untick()] : [close(), after(i, untick)])
    const answers = `${await closed.clone().text()} ${await off.clone().text()}`
    expect([closed.status, off.status], answers).toEqual([200, 200])
    const ended = [...await ownerDb.execute(sql`select outcome, tidak_ikut_reason as reason from wisuda_entries where round_id = ${round.id}`)] as { outcome: string; reason: string | null }[]
    expect([[{ outcome: 'tidak_hadir', reason: null }], [{ outcome: 'tidak_ikut', reason: 'biaya kuliah belum lunas' }]], answers).toContainEqual(ended)
  }
}, TIMEOUT)

test(`Unggah tugas akhir and Simpan nilai ujian laporan magang 0 on one D3 student: the document only lands on a magang that still passes (x${N})`, async () => {
  const order = new Set<string>()
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `26FBS5${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd3', status: 'training', statusSince: '2026-02-01', ...placed })
    expect(await (await upload(one, s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passOnPembimbing(s.profileId)
    const fail = () => call(app, 'PATCH', '/api/magang/nilai', { cookie: two, json: { studentProfileId: s.profileId, exam: 'ujian_laporan', role: 'pembimbing', scores: { format: 0, bimbingan: 0, ketepatan: 0 } } })
    // Odd rounds hold the upload back, even rounds the nilai, so each gets to lock the student first
    const [ta, nilai] = await Promise.all(i % 2 ? [after(i, () => uploadTugasAkhir(one, s.profileId)), fail()] : [uploadTugasAkhir(one, s.profileId), after(i, fail)])
    const answers = `${await ta.clone().text()} ${await nilai.clone().text()}`
    expect(nilai.status, answers).toBe(200)
    order.add(ta.status === 200 ? 'upload' : 'nilai')
    if (ta.status === 200) {
      // The upload first: the nilai may change after it
      expect(await count(sql`select 1 from tugas_akhir where student_profile_id = ${s.profileId} and drive_id is not null`), answers).toBe(1)
    } else {
      // The nilai first: the upload names the magang
      expect([ta.status, (await ta.json()).error.code], answers).toEqual([409, 'MAGANG_BELUM_LULUS'])
      expect(await count(sql`select 1 from tugas_akhir where student_profile_id = ${s.profileId}`), answers).toBe(0)
    }
    expect(await broken()).toEqual([])
  }
  // shortcut: the timing decides which goes first, so only a long run (RACE_N >= 10) is checked for both
  if (N >= 10) expect([...order].sort()).toEqual(['nilai', 'upload'])
}, TIMEOUT)

// Simpan nilai mata kuliah takes the rounds lock first, as Luluskan does (spec 2026-11-29 D14)
test(`Luluskan and Simpan nilai mata kuliah setting a final of 0 on one student: never Lulus on a 0 (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  // A closed past term: Staf Akademik still corrects its nilai
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const zero = { kehadiran: 0, tugas: 0, sikap: 0, praktik: 0, ujian: 0 }
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `26FBS7${String(i).padStart(4, '0')}`, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ...placed })
    expect(await (await upload(one, s.profileId)).json()).toEqual({ outcome: 'diterima' })
    await passNilai(s.profileId)
    const row = await tookCourse(s.profileId, { courseId: (await makeCourse(`RC${i}`)).id, termId: term.id, score: 80 })
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const fail = () => call(app, 'PUT', `/api/class-offerings/${row.offeringId}/nilai`, { cookie: two, json: { rows: [{ enrollmentId: row.enrollmentId, scores: zero }] } })
    // Odd rounds hold Luluskan back, even rounds the nilai, so each gets to lock first
    const [lulus, nilai] = await Promise.all(i % 2 ? [after(i, press), fail()] : [press(), after(i, fail)])
    const answers = `${await lulus.clone().text()} ${await nilai.clone().text()}`
    expect(lulus.status, answers).toBe(200)
    const { changed, skipped } = await lulus.json() as { changed: number; skipped: { reason: string }[] }
    if (changed === 1) {
      // Luluskan first: the nilai is locked once Lulus
      expect([nilai.status, (await nilai.json()).error.code], answers).toEqual([409, 'NILAI_TERKUNCI'])
    } else {
      // The nilai first: Luluskan names the mata kuliah
      expect([nilai.status, skipped.map((x) => x.reason)], answers).toEqual([200, ['NILAI_MATA_KULIAH']])
      expect(await count(sql`select 1 from wisuda_records where student_profile_id = ${s.profileId}`)).toBe(0)
    }
    expect(await broken()).toEqual([])
  }
}, TIMEOUT)

// Luluskan reads the mata kuliah before it writes Lulus; whatever adds a counted row for the student in between must wait
// for it or go first (fix round 1). Each pair: never Lulus with a counted mata kuliah unscored (broken() clean every round).
// The student is ready for Luluskan but for one row, In house in kelas `kelasId` (FBS D1 2026).
async function readyInKelas(cookie: string, nim: string, kelasId: string, placed: { ojtPartnerId: string; supervisorId: string }) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', cohortId: kelasId, ...placed })
  expect(await (await upload(cookie, s.profileId)).json()).toEqual({ outcome: 'diterima' })
  await passNilai(s.profileId)
  return s
}
const kelasCode = (prefix: string, i: number) => `${prefix}${String(i).padStart(3, '0')}`
const outcome = async (lulus: Response, other: Response, otherOk: number[]) => {
  const answers = `${await lulus.clone().text()} ${await other.clone().text()}`
  expect(lulus.status, answers).toBe(200)
  expect(otherOk, answers).toContain(other.status)
  const { changed, skipped } = await lulus.json() as { changed: number; skipped: { reason: string }[] }
  if (!changed) expect(skipped.map((x) => x.reason), answers).toEqual(['NILAI_MATA_KULIAH'])
  expect(await broken()).toEqual([])
}

test(`Luluskan and Mulai semester of a semester where the student has an unscored row: never Lulus on it (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  const course = (await makeCourse('RM101')).id
  for (let i = 0; i < N; i++) {
    // The running semester closed, the next one prepared with the student's row in it
    const [active] = [...(await ownerDb.execute(sql`select id from terms where is_active`))] as { id: string }[]
    if (active) expect((await call(app, 'POST', `/api/terms/${active.id}/close`, { cookie: one })).status).toBe(200)
    const term = await makeTerm({ academicYear: 2030 + i, kind: 'ganjil' })
    const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, code: kelasCode('RM', i) })
    const s = await readyInKelas(one, `26FBS8${String(i).padStart(4, '0')}`, kelas.id, placed)
    await tookCourse(s.profileId, { courseId: course, termId: term.id, score: null, cohortId: kelas.id })
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const mulai = () => call(app, 'POST', `/api/terms/${term.id}/activate`, { cookie: two })
    const [lulus, started] = await Promise.all(i % 2 ? [after(i, press), mulai()] : [press(), after(i, mulai)])
    await outcome(lulus, started, [200])
  }
}, TIMEOUT)

test(`Luluskan and Buat kelas kuliah for the student's kelas: never Lulus beside a new unscored row (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [(await makeCourse('RG101')).id] })
  for (let i = 0; i < N; i++) {
    const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, code: kelasCode('RG', i) })
    const s = await readyInKelas(one, `26FBS9${String(i).padStart(4, '0')}`, kelas.id, placed)
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const generate = () => call(app, 'POST', '/api/class-offerings/generate', { cookie: two, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
    const [lulus, made] = await Promise.all(i % 2 ? [after(i, press), generate()] : [press(), after(i, generate)])
    await outcome(lulus, made, [200])
  }
}, TIMEOUT)

test(`Luluskan and Pulihkan of a cancelled class the student was in: never Lulus beside a revived unscored row (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const placed = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const course = (await makeCourse('RP101')).id
  for (let i = 0; i < N; i++) {
    const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, code: kelasCode('RP', i) })
    const s = await readyInKelas(one, `26FBS0${String(i).padStart(4, '0')}`, kelas.id, placed)
    // A retake added by hand, its class cancelled since
    const row = await tookCourse(s.profileId, { courseId: course, termId: term.id, score: null, left: 'cancelled', cohortId: kelas.id })
    await db.update(enrollments).set({ source: 'manual' }).where(eq(enrollments.id, row.enrollmentId))
    await db.update(classOfferings).set({ cancelledAt: new Date() }).where(eq(classOfferings.id, row.offeringId))
    const press = () => call(app, 'POST', '/api/magang/luluskan', { cookie: one, json: { target: { ids: [s.profileId] } } })
    const restore = () => call(app, 'POST', `/api/class-offerings/${row.offeringId}/restore`, { cookie: two })
    const [lulus, restored] = await Promise.all(i % 2 ? [after(i, press), restore()] : [press(), after(i, restore)])
    await outcome(lulus, restored, [200])
  }
}, TIMEOUT)


// The two magang pairs above made certain: the other request runs while the laporan is on its way to Drive, after the
// upload's first look and before its transaction
// The period the laporan's Kembali began and the one under it, newest first
const periods = async (profileId: string) => [...(await ownerDb.execute(sql`select status, started_on, magang_id from status_periods where student_profile_id = ${profileId} order by seq desc limit 2`))]
const magangId = async (profileId: string) => ([...(await ownerDb.execute(sql`select id from magang where student_profile_id = ${profileId}`))][0] as { id: string }).id

test('Kembali dari tempat magang that lands during the upload: the laporan takes the returned student, and ends no magang itself', async () => {
  const staff = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS5001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  fakeDrive.onUpload = async () => {
    expect((await (await call(app, 'POST', '/api/magang/return', { cookie: staff, json: { target: { ids: [s.profileId] }, on: '2026-10-20' } })).json()).changed).toBe(1)
  }
  const up = await upload(staff, s.profileId)
  expect(up.status, await up.clone().text()).toBe(200)
  expect(await laporanAfterKembali(s.profileId)).toBe(1)
  // In house from the day they returned, a period Kembali began; the laporan ended no magang, so its Urungkan keeps it
  expect(await periods(s.profileId)).toMatchObject([{ status: 'in_house', started_on: '2026-10-20', magang_id: await magangId(s.profileId) }, { status: 'training' }])
  expect([...(await ownerDb.execute(sql`select ended_by_laporan from magang where student_profile_id = ${s.profileId}`))]).toEqual([{ ended_by_laporan: false }])
  expect(await broken()).toEqual([])
})

test('Urungkan kembali that lands during the upload: the laporan ends the reopened magang', async () => {
  const staff = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS5002', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await (await call(app, 'POST', '/api/magang/return', { cookie: staff, json: { target: { ids: [s.profileId] }, on: '2026-10-20' } })).json()).changed).toBe(1)
  fakeDrive.onUpload = async () => {
    expect((await (await call(app, 'POST', '/api/magang/undo', { cookie: staff, json: { ids: [s.profileId], step: 'kembali' } })).json()).changed).toBe(1)
  }
  const up = await upload(staff, s.profileId)
  expect(up.status, await up.clone().text()).toBe(200)
  expect(await laporanAfterKembali(s.profileId)).toBe(1)
  // Urungkan unggah laporan will reopen that magang and take them back to Training from Mulai
  expect(await periods(s.profileId)).toMatchObject([{ status: 'in_house', magang_id: await magangId(s.profileId) }, { status: 'training', started_on: '2026-02-01' }])
  expect([...(await ownerDb.execute(sql`select ended_by_laporan from magang where student_profile_id = ${s.profileId}`))]).toEqual([{ ended_by_laporan: true }])
  expect(await broken()).toEqual([])
})

test(`Buat kelas kuliah with a new semester number and Pulihkan of one of the kelas's cancelled classes: never a restored class deleted (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('RS101')).id] })
  await makePackage({ semester: 2, courseIds: [(await makeCourse('RS201')).id] })
  for (let i = 0; i < N; i++) {
    const kelas = await makeCohort({ intakeYear: 2026, code: kelasCode('RS', i) })
    await makeStudent({ cohortId: kelas.id, nim: `26FBS5${String(i).padStart(4, '0')}` })
    const generate = (semester: number) => call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester }] } })
    await generate(1)
    const x = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, kelas.id)))
    await call(app, 'POST', `/api/class-offerings/${x.id}/cancel`, { cookie: one })
    const restore = () => call(app, 'POST', `/api/class-offerings/${x.id}/restore`, { cookie: two })
    const [made, restored] = await Promise.all(i % 2 ? [after(i, () => generate(2)), restore()] : [generate(2), after(i, restore)])
    expect(made.status).toBe(200)
    const [still] = await db.select().from(classOfferings).where(eq(classOfferings.id, x.id))
    // Pulihkan landed first, and the run left the live class alone; or the run replaced it first, and Pulihkan found nothing
    expect([restored.status, !!still && !still.cancelledAt], await restored.clone().text()).toEqual(restored.status === 200 ? [200, true] : [404, false])
  }
}, TIMEOUT)

test(`a Cuti student back In house during Buat kelas kuliah of a new course for their kelas joins the new class (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const pkg = await makePackage({ semester: 1, courseIds: [(await makeCourse('RB101')).id] })
  const added = (await makeCourse('RB102')).id
  const kelasIds: string[] = []
  const students: string[] = []
  for (let i = 0; i < N; i++) {
    const kelas = await makeCohort({ intakeYear: 2026, code: kelasCode('RB', i) })
    // On magang: keeps the kelas's program in the run while the other is on Cuti (Cuti members don't, SPI 2026-11-27)
    await setStatus((await makeStudent({ cohortId: kelas.id, nim: `26FBS6${String(i).padStart(4, '0')}` })).profileId, 'training')
    const s = await makeStudent({ cohortId: kelas.id, nim: `26FBS4${String(i).padStart(4, '0')}` })
    await call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
    await setStatus(s.profileId, 'cuti')
    kelasIds.push(kelas.id)
    students.push(s.profileId)
  }
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: added })
  for (let i = 0; i < N; i++) {
    const generate = () => call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: kelasIds[i], semester: 1 }] } })
    const back = () => call(app, 'PATCH', `/api/students/${students[i]}`, { cookie: two, json: { status: 'in_house' } })
    const [made, ret] = await Promise.all(i % 2 ? [after(i, generate), back()] : [generate(), after(i, back)])
    expect([made.status, ret.status]).toEqual([200, 200])
    expect(await count(sql`select 1 from enrollments where student_profile_id = ${students[i]} and course_id = ${added} and left_reason is null`)).toBe(1)
  }
}, TIMEOUT)

test(`a kelas move into a kelas while one of its classes is cancelled never leaves a counted row in the cancelled class (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('RC101')).id, (await makeCourse('RC102')).id] })
  for (let i = 0; i < N; i++) {
    const b = await makeCohort({ intakeYear: 2026, code: kelasCode('RC', i) })
    await makeStudent({ cohortId: b.id, nim: `26FBS3${String(i).padStart(4, '0')}` })
    await call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: b.id, semester: 1 }] } })
    const x = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
    const s = await makeStudent({ jurusan: 'FBS', level: 'd2', nim: `26FBS2${String(i).padStart(4, '0')}`, statusSince: '2027-08-01' })
    const move = () => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: two, json: { cohortId: b.id } })
    const cancel = () => call(app, 'POST', `/api/class-offerings/${x.id}/cancel`, { cookie: one })
    const [moved, cancelled] = await Promise.all(i % 2 ? [after(i, move), cancel()] : [move(), after(i, cancel)])
    expect([moved.status, cancelled.status]).toEqual([200, 200])
    expect(await count(sql`select 1 from enrollments where offering_id = ${x.id} and left_reason is null`)).toBe(0)
  }
}, TIMEOUT)

test(`Hapus semester of a never-started semester and Pulihkan of its one cancelled class: never a live class deleted (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const mk = await makeCourse('HS101')
  const kelas = await makeCohort({ intakeYear: 2026, code: 'HS1' })
  for (let i = 0; i < N; i++) {
    const term = await makeTerm({ academicYear: 2060 + i, kind: 'ganjil' })
    const x = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1, cancelledAt: new Date() }).returning())
    const del = () => call(app, 'DELETE', `/api/terms/${term.id}`, { cookie: one })
    const restore = () => call(app, 'POST', `/api/class-offerings/${x.id}/restore`, { cookie: two })
    const [deleted, restored] = await Promise.all(i % 2 ? [after(i, del), restore()] : [del(), after(i, restore)])
    const answers = `${await deleted.clone().text()} ${await restored.clone().text()}`
    const [still] = await db.select().from(classOfferings).where(eq(classOfferings.id, x.id))
    // Pulihkan landed first: the semester has a live class and stays; or Hapus did, and Pulihkan found nothing
    if (restored.status === 200) expect([deleted.status, !!still && !still.cancelledAt], answers).toEqual([409, true])
    else expect([deleted.status, restored.status, still], answers).toEqual([204, 404, undefined])
  }
}, TIMEOUT)

// Isi dosen otomatis locks the semester's classes in id order; Buat kelas kuliah locks each kelas's classes to check them.
// The class of the kelas asked for first, with the higher id, is held here until both requests wait on it
test(`Buat kelas kuliah for two kelas and Isi dosen otomatis on the same semester never deadlock (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('DL101')).id] })
  await makePackage({ semester: 2, courseIds: [(await makeCourse('DL201')).id] })
  for (let i = 0; i < N; i++) {
    const pair: { kelas: string; classId: string }[] = []
    for (const k of [0, 1]) {
      const kelas = await makeCohort({ intakeYear: 2026, code: kelasCode(`D${k}`, i) })
      await makeStudent({ cohortId: kelas.id, nim: `26FBS6${k}${String(i).padStart(3, '0')}` })
      await call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
      pair.push({ kelas: kelas.id, classId: defined((await db.select().from(classOfferings).where(eq(classOfferings.cohortId, kelas.id)))[0]).id })
    }
    pair.sort((a, b) => b.classId.localeCompare(a.classId))
    let made: Promise<Response> | undefined
    let filled: Promise<Response> | undefined
    await ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select 1 from class_offerings where id = ${defined(pair[0]).classId} for update`)
      // Another semester number while the classes are live: each kelas is skipped once its classes are locked and read
      made = call(app, 'POST', '/api/class-offerings/generate', { cookie: one, json: { termId: term.id, cohorts: pair.map((p) => ({ cohortId: p.kelas, semester: 2 })) } })
      await new Promise((done) => setTimeout(done, 150))
      filled = call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie: two, json: { termId: term.id } })
      await new Promise((done) => setTimeout(done, 150))
    })
    const [a, b] = await Promise.all([made!, filled!])
    expect([a.status, b.status], `${await a.clone().text()} ${await b.clone().text()}`).toEqual([200, 200])
  }
}, TIMEOUT + N * 400)

// The transkrip download reads Lulus, then locks the settings row and the entry and reads it again: an Urungkan lulus
// that commits in between leaves the entry with no number, and one that comes after the number is refused
// (UNDO_NOMOR_SERTIFIKAT), so never a number on an entry that isn't Lulus (audit 2026-12-09)
test(`a transkrip download beside Urungkan lulus never numbers an entry that ends not Lulus (x${N})`, async () => {
  const cookie = await cookieFor(app)
  await ownerDb.execute(sql`update app_settings set confirmed_at = now()`)
  for (let i = 0; i < N; i++) {
    const s = await makeStudent({ nim: `24FBS7${String(i).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1' })
    await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
    const [download, undo] = await Promise.all([
      call(app, 'GET', `/api/students/${s.profileId}/documents/transkrip?format=pdf`, { cookie }),
      after(i, () => call(app, 'POST', '/api/magang/lulus/undo', { cookie, json: { ids: [s.profileId] } })),
    ])
    expect([200, 409], await download.clone().text()).toContain(download.status)
    expect(undo.status, await undo.clone().text()).toBe(200)
    expect(await count(sql`select 1 from student_profiles p join current_periods cp on cp.student_profile_id = p.id
      where p.id = ${s.profileId} and cp.status <> 'lulus' and p.certificate_number is not null`)).toBe(0)
  }
}, TIMEOUT)

// SAK-23: an Impor nilai sebelum sistem reads each row's program before its transaction. A program fix committing in between
// leaves the rows checked against the old program, so the import, once it holds the entries, sees the change and refuses.
// The fix in flight is played by a transaction holding the entry row.
test('an Impor nilai sebelum sistem refuses when the program changed while it waited', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '24FBS8101', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK501')
  const file = await sheetFile([['NIM', 'Program', 'Kode mata kuliah', 'Semester', 'Nilai'], ['24FBS8101', 'D3', 'MK501', 5, 80]])
  let imp: Promise<Response> | undefined
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select 1 from student_profiles where id = ${s.profileId} for no key update`)
    imp = uploadFile(app, '/api/students/prior-grades/import', { cookie, file })
    await new Promise((done) => setTimeout(done, 300))
    await tx.execute(sql`update student_profiles set level = 'd1' where id = ${s.profileId}`)
  })
  const res = await imp!
  expect([res.status, (await res.json()).error?.code]).toEqual([409, 'IMPORT_CONFLICT'])
  expect(await count(sql`select 1 from prior_course_grades where student_profile_id = ${s.profileId}`)).toBe(0)
})

// A program fix deletes the untouched class rows once it finds no absensi. An absensi save holds its class row for update
// and writes its marks later; the fix waits for it and then refuses, never leaving a mark in a class the student left
// (audit 2026-12-09). The save in flight is played by a transaction holding the class row.
test('a program fix waits for an absensi save in flight and then refuses', async () => {
  const cookie = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const mk = await makeCourse('AB101')
  await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [mk.id] })
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2027, code: 'AB001' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const s = await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '27FBS8001' })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, source: 'kelas' })
  const m = firstRow([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${o.id}, current_date - 1, '08:00', current_date - 1, '08:00', '10:00') returning id`))] as { id: string }[])
  let fix: Promise<Response> | undefined
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select 1 from class_offerings where id = ${o.id} for update`)
    fix = call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { level: 'd2' } })
    await new Promise((done) => setTimeout(done, 300))
    await tx.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${s.profileId}, 'hadir')`)
  })
  const res = await fix!
  expect([res.status, (await res.json()).error?.code]).toEqual([409, 'PROGRAM_HAS_CLASSES'])
  expect(await count(sql`select 1 from enrollments where student_profile_id = ${s.profileId}`)).toBe(1)
})

test(`a Kurikulum save and deleting its jurusan at the same moment: one wins, never a 500 (x${N})`, async () => {
  const cookie = await cookieFor(app)
  const course = await makeCourse('MK01')
  for (let i = 0; i < N; i++) {
    const j = await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: `RC${'ABCDEFGHIJ'[i % 10]}${'ABCDEFGHIJ'[Math.floor(i / 10) % 10]}`, name: `Race ${i}` } })).json()
    const [save, del] = await Promise.all([
      call(app, 'PUT', `/api/curriculum-packages/${j.id}/d1/1`, { cookie, json: { courseIds: [course.id] } }),
      after(i, () => call(app, 'DELETE', `/api/jurusan/${j.id}`, { cookie })),
    ])
    // Saved first: the jurusan is in use. Deleted first: the save finds no jurusan
    expect([save.status, del.status]).toEqual(save.status === 200 ? [200, 409] : [404, 204])
  }
}, TIMEOUT)

test(`Buat kelas kuliah and a hand add of the same student to the same course in another kelas: one counted row, never a 500 (x${N})`, async () => {
  const cookie = await cookieFor(app)
  const course = await makeCourse('MK101')
  // Two courses, so the student keeps a row in their own kelas whichever wins: holding every course of it elsewhere is
  // flagged by the nightly class rule even with no race (an open question, 2026-12-11)
  await makePackage({ jurusan: 'FBS', level: 'd2', semester: 1, courseIds: [course.id, (await makeCourse('MK102')).id] })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  for (let i = 0; i < N; i++) {
    const own = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: `A${i}`, currentSemester: 1 })
    const other = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: `B${i}`, currentSemester: 1 })
    await makeStudent({ cohortId: other.id, nim: `26FBS30${String(i).padStart(2, '0')}` })
    await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: other.id, semester: 1 }] } })
    const otherClass = firstRow(await db.select({ id: classOfferings.id }).from(classOfferings).where(and(eq(classOfferings.cohortId, other.id), eq(classOfferings.courseId, course.id))))
    const s = await makeStudent({ cohortId: own.id, nim: `26FBS40${String(i).padStart(2, '0')}` })
    const [run, add] = await Promise.all([
      call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: own.id, semester: 1 }] } }),
      after(i, () => call(app, 'POST', `/api/class-offerings/${otherClass.id}/enrollments`, { cookie, json: { studentProfileId: s.profileId } })),
    ])
    expect(run.status).toBe(200)
    expect(add.status).not.toBe(500)
    expect(await count(sql`select 1 from enrollments where student_profile_id = ${s.profileId} and course_id = ${course.id} and (left_reason is null or left_reason = 'status')`)).toBe(1)
  }
  expect(await broken()).toEqual([])
}, TIMEOUT)

test('a NIP another save commits while a new employee waits on it answers EMPLOYEE_NUMBER_TAKEN, not a 500', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const holder = await createUser({ roles: ['dosen'] })
  let pending: Promise<Response> | undefined
  await ownerDb.transaction(async (tx) => {
    await tx.insert(employeeProfiles).values({ userId: holder.id, employeeNumber: '19870101' })
    pending = call(app, 'POST', '/api/employees', { cookie: admin, json: { name: 'Pegawai Baru', email: 'baru@spi.test', employeeNumber: '19870101', roles: ['dosen'], sendEmail: false } })
    // Past the pre-check, which can't see this row yet: commit only once the insert waits on the unique index
    for (let i = 0; i < 100 && !(await count(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`)); i++) await new Promise((done) => setTimeout(done, 50))
    expect(await count(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`)).toBe(1)
  })
  const res = await pending!
  expect([res.status, (await res.json()).error?.code]).toEqual([409, 'EMPLOYEE_NUMBER_TAKEN'])
})

test(`two Aktifkan akun login at once send one password per account (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const email = `race${i}@mail.test`
    const s = await makeStudent({ nim: `31FBS9${String(i).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1', intakeYear: 2031 })
    await db.update(users).set({ passwordHash: UNUSABLE_PASSWORD_HASH, email }).where(eq(users.id, s.userId))
    const json = { target: { ids: [s.profileId] }, resend: false }
    const results = await Promise.all([
      call(app, 'POST', '/api/students/login-activation', { cookie: one, json }),
      after(i, () => call(app, 'POST', '/api/students/login-activation', { cookie: two, json })),
    ])
    for (const r of results) expect(r.status, await r.clone().text()).toBe(200)
    const mails = fakeMail.sent.filter((m) => m.to === email)
    expect(mails.length).toBe(1)
    const password = defined(mails[0]).text.match(/Kata sandi sementara: (\S+)/)![1]
    expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: email, password } })).status).toBe(200)
  }
}, TIMEOUT)

test(`two Kirim ulang at once leave each account one working password, and it was mailed (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const email = `ulang${i}@mail.test`
    const s = await makeStudent({ nim: `31FBS8${String(i).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1', intakeYear: 2031 })
    await db.update(users).set({ passwordHash: UNUSABLE_PASSWORD_HASH, email }).where(eq(users.id, s.userId))
    const json = { target: { ids: [s.profileId] }, resend: true }
    const results = await Promise.all([
      call(app, 'POST', '/api/students/login-activation', { cookie: one, json }),
      after(i, () => call(app, 'POST', '/api/students/login-activation', { cookie: two, json })),
    ])
    for (const r of results) expect(r.status, await r.clone().text()).toBe(200)
    const mailed = fakeMail.sent.filter((m) => m.to === email).map((m) => m.text.match(/Kata sandi sementara: (\S+)/)![1])
    const works = []
    for (const password of mailed) works.push((await call(app, 'POST', '/api/auth/login', { json: { identifier: email, password } })).status === 200)
    expect(works.filter(Boolean).length).toBe(1)
  }
}, TIMEOUT)

test(`two Aktifkan akun login on different programs of one student send one email (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const email = `dua${i}@mail.test`
    const nim = `31FBS7${String(i).padStart(3, '0')}`
    const d1 = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', intakeYear: 2031, status: 'naik_program' })
    const d2 = await makeStudent({ nim, userId: d1.userId, jurusan: 'FBS', level: 'd2', intakeYear: 2031 })
    await db.update(users).set({ passwordHash: UNUSABLE_PASSWORD_HASH, email }).where(eq(users.id, d1.userId))
    const results = await Promise.all([
      call(app, 'POST', '/api/students/login-activation', { cookie: one, json: { target: { ids: [d1.profileId] } } }),
      after(i, () => call(app, 'POST', '/api/students/login-activation', { cookie: two, json: { target: { ids: [d2.profileId] } } })),
    ])
    for (const r of results) expect(r.status, await r.clone().text()).toBe(200)
    expect(fakeMail.sent.filter((m) => m.to === email).length).toBe(1)
  }
}, TIMEOUT)

// Admin Sistem's Atur peran locks the user row, then replaces its roles. A dosen save that waits on that lock must look at
// the roles again afterwards: checked in the same statement, it kept the snapshot from before the wait (SAK-58)
const whileLosingDosenRole = async (userId: string, run: () => Promise<Response>) => {
  let pending: Promise<Response> | undefined
  let settled = false
  await ownerDb.transaction(async (tx) => {
    await tx.execute(sql`select id from users where id = ${userId} for update`)
    await tx.execute(sql`delete from user_roles where user_id = ${userId} and role = 'dosen'`)
    pending = run().finally(() => { settled = true })
    await new Promise((done) => setTimeout(done, 300))
    expect(settled).toBe(false)
  })
  return pending!
}

test('a class\'s dosen saved while that person loses the dosen role is refused (SAK-58)', async () => {
  const term = await makeTerm({ academicYear: 2042, kind: 'ganjil', isActive: true })
  const { offeringId } = await dosenClass(97, term)
  const andi = await makeDosen({ name: 'Pak Andi' })
  const res = await whileLosingDosenRole(andi.id, async () => call(app, 'PUT', `/api/class-offerings/${offeringId}/lecturers`, { cookie: await cookieFor(app), json: { userIds: [andi.id] } }))
  expect([res.status, (await res.json()).error?.code]).toEqual([400, 'NOT_A_LECTURER'])
  expect((await db.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, offeringId))).map((r) => r.userId)).not.toContain(andi.id)
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
})

test('Isi dosen otomatis while the listed dosen loses the dosen role leaves the class without them (SAK-58)', async () => {
  const term = await makeTerm({ academicYear: 2043, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'T96' })
  const course = await makeCourse('TS96')
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: course.id, semester: 1 }).returning({ id: classOfferings.id }))
  const budi = await makeDosen({ name: 'Pak Budi' })
  await db.insert(employeeCourses).values({ userId: budi.id, courseId: course.id })
  const cookie = await cookieFor(app)
  const res = await whileLosingDosenRole(budi.id, () => call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: term.id } }))
  expect(res.status).toBe(200)
  expect(await db.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, o.id))).toEqual([])
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
})

test(`a class's dosen saved and Atur peran taking that dosen role at the same moment: exactly one wins (x${N}, SAK-58)`, async () => {
  const term = await makeTerm({ academicYear: 2044, kind: 'ganjil', isActive: true })
  const staff = await cookieFor(app)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  for (let i = 0; i < N; i++) {
    const { offeringId } = await dosenClass(200 + i, term)
    const x = await makeDosen({ name: `Dosen R${i}` })
    const pair = await Promise.all([
      call(app, 'PUT', `/api/class-offerings/${offeringId}/lecturers`, { cookie: staff, json: { userIds: [x.id] } }),
      call(app, 'PUT', `/api/users/${x.id}/roles`, { cookie: admin, json: { roles: ['pimpinan'] } }),
    ])
    for (const r of pair) expect(r.status, await r.clone().text()).toBeLessThan(500)
    // The class gets the dosen and Atur peran answers STILL_TEACHING, or the role goes and the save answers NOT_A_LECTURER
    expect(pair.map((r) => r.status).filter((c) => c === 200), await pair[1].clone().text()).toHaveLength(1)
  }
  expect(await broken()).not.toContain('a class of a term that is not over taught by someone who is not an active dosen')
  await ownerDb.execute(sql`update terms set is_active = false where id = ${term.id}`)
}, TIMEOUT)
